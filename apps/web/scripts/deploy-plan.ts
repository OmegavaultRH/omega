// Sends a deploy plan from the terminal: the same plans, checks and records as /admin/deploy, signed by a Foundry
// keystore on this machine (one password for the whole plan instead of one wallet prompt per step).
// The password is typed once (hidden); cast reads it from a 0600 file in a private temp folder, removed on exit.
//
//   node apps/web/scripts/deploy-plan.ts --plan <plan.json> --rpc <chain rpc> [--account omega-deployer | --keystore <file>]
//                                        [--out <dir>] [--yes-fingerprint <0x…>]
//
// Import the deployer key once, typed into Foundry's own prompt (it is stored encrypted, never in a file you write):
//   ~/.foundry/bin/cast wallet import omega-deployer --interactive
//
// Per step, exactly like the page (apps/web/src/flows/deploy.ts): simulate (eth_estimateGas), send with the step's
// planned nonce, read the mined transaction back and compare it field by field, check the created code. Before every
// step the account's confirmed AND pending transaction counts must both equal the step's nonce, so a step is never sent
// twice and nothing runs after a transaction this script did not send. Any difference stops the run.
// A run can be repeated: steps this script already sent (its progress file in --out) are read back and checked, then
// skipped. Steps sent some other way (the page) stop the run: make a plan for the rest with plan.mjs --resume.
// At the end: the plan's verification reads, the code checks, and the deployments record (the same file the page gives).
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDeploymentsFile,
  deploymentsFileName,
  describeStep,
  fingerprintMatches,
  planFingerprintLine,
  validatePlan,
  type DeployPlan,
  type PlanStep,
} from "../../../packages/chain/src/deployPlan.ts";
import {
  confirmStep,
  estimateStep,
  preflight,
  readChainState,
  runVerification,
  StopError,
  verifyPhaseCode,
  waitReceipt,
  type Rpc,
} from "../src/flows/deploy.ts";

const CAST =
  process.env.OMEGA_CAST ?? path.join(os.homedir(), ".foundry/bin/cast");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function die(msg: string): never {
  console.error(`\nSTOP: ${msg}`);
  process.exit(1);
}

/**
 * The keystore password for cast: cast only reads it from a regular file (--password-file). It lives in a private
 * temporary folder (0700, file 0600) for the length of the run and is removed on exit, Ctrl-C or any stop.
 */
let pwDir: string | null = null;
function passwordFile(password: string): string {
  pwDir = mkdtempSync(path.join(os.tmpdir(), "omega-deploy-"));
  chmodSync(pwDir, 0o700);
  const f = path.join(pwDir, "pw");
  writeFileSync(f, password, { mode: 0o600 });
  return f;
}
function removePasswordFile(): void {
  if (pwDir) rmSync(pwDir, { recursive: true, force: true });
  pwDir = null;
}
process.on("exit", removePasswordFile);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => process.exit(130));

/** Runs cast with the keystore password file (never on argv or in the environment). */
function cast(args: string[], pwFile: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ETH_PASSWORD;
    // The password option goes first: `cast send … --create <code>` must end with the creation code.
    const p = spawn(
      CAST,
      [
        args[0]!,
        ...(args[0] === "wallet" ? [args[1]!] : []),
        "--password-file",
        pwFile,
        ...args.slice(args[0] === "wallet" ? 2 : 1),
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) =>
      code === 0
        ? resolve(out.trim())
        : reject(
            new Error(
              (err || out).trim().split("\n").slice(-3).join(" ") ||
                `cast exited ${code}`,
            ),
          ),
    );
  });
}

/** Reads a line from the terminal; hidden = no echo (for the password). Input after the line is kept for the next. */
let pending = "";
async function ask(prompt: string, hidden = false): Promise<string> {
  process.stdout.write(prompt);
  const stdin = process.stdin;
  const raw = hidden && stdin.isTTY;
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const onData = (chunk: string) => {
      for (let i = 0; i < chunk.length && !done; i++) {
        const c = chunk[i]!;
        if (c === "\n" || c === "\r" || c === "\u0004") {
          done = true;
          let rest = chunk.slice(i + 1);
          if (c === "\r" && rest.startsWith("\n")) rest = rest.slice(1);
          pending = rest;
          stdin.off("data", onData);
          if (raw) stdin.setRawMode(false);
          stdin.pause();
          if (hidden || !stdin.isTTY) process.stdout.write("\n");
          resolve(buf);
        } else if (c === "\u0003") {
          if (raw) stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        } else if (c === "\u007f" || c === "\b") buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    const first = pending;
    pending = "";
    if (first) onData(first);
    if (done) return;
    if (raw) stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

/** A read-only JSON-RPC client in the page's Rpc shape. eth_sendTransaction is refused: sending goes through cast. */
function httpRpc(url: string): Rpc {
  let id = 0;
  return {
    async request({ method, params }: { method: string; params?: unknown }) {
      if (method === "eth_sendTransaction")
        throw new Error("not through this client");
      if (method === "eth_accounts") return [];
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ++id,
              method,
              params: params ?? [],
            }),
          });
          const j = (await r.json()) as {
            result?: unknown;
            error?: { message: string; code?: number };
          };
          if (j.error)
            throw Object.assign(new Error(j.error.message), {
              rpc: true,
              code: j.error.code,
            });
          return j.result;
        } catch (e) {
          if ((e as { rpc?: boolean }).rpc || attempt >= 4) throw e;
          await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
        }
      }
    },
  } as Rpc;
}

const q = async <T>(
  rpc: Rpc,
  method: string,
  params: unknown[] = [],
): Promise<T> => (await rpc.request({ method, params } as never)) as T;
const num = (h: unknown) => Number(BigInt(h as string));

async function main() {
  const planPath = arg("--plan") ?? die("--plan <plan.json> is required.");
  const url = arg("--rpc") ?? die("--rpc <the chain RPC URL> is required.");
  const account = arg("--account");
  const keystore = arg("--keystore");
  if (!account && !keystore)
    die(
      "give --account <name> (cast wallet import <name> --interactive) or --keystore <file>.",
    );
  const signer = keystore ? ["--keystore", keystore] : ["--account", account!];

  const rpc = httpRpc(url);
  const chainId = num(await q(rpc, "eth_chainId"));
  const parsed = validatePlan(JSON.parse(readFileSync(planPath, "utf8")), {
    chainId,
  });
  if (!parsed.ok)
    die(
      `the plan is refused:\n  ${parsed.problems.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join("\n  ")}`,
    );
  const plan = (parsed as { ok: true; plan: DeployPlan }).plan;
  const steps: PlanStep[] = plan.phases.flatMap((ph) => ph.steps);

  console.log(`\nPlan ${path.basename(planPath)}`);
  console.log(
    `  chain ${plan.chainId} · deployer ${plan.deployer} · ${steps.length} steps from nonce ${plan.startNonce}`,
  );
  console.log(`  ${planFingerprintLine(plan)}`);
  if (chainId !== plan.chainId)
    die(`the RPC is chain ${chainId}, the plan is for chain ${plan.chainId}.`);

  // Fingerprint: typed (or passed) exactly, as on the page.
  const typed =
    arg("--yes-fingerprint") ??
    (await ask(
      "\nType the fingerprint printed when the plan was made (0x…): ",
    ));
  if (!fingerprintMatches(plan, typed))
    die("the fingerprint does not match this plan. Nothing was sent.");

  const password = passwordFile(
    await ask(`Keystore password for ${keystore ?? account}: `, true),
  );
  const signerAddress = await cast(
    ["wallet", "address", ...signer],
    password,
  ).catch((e) =>
    die(`cast could not open the keystore: ${(e as Error).message}`),
  );
  if (signerAddress.toLowerCase() !== plan.deployer.toLowerCase())
    die(
      `the keystore is ${signerAddress}; this plan can only be signed by ${plan.deployer}.`,
    );

  // Steps already on chain: only those this script sent (its progress file), each read back and checked again.
  const outDir = arg("--out") ?? path.join(os.homedir(), "Downloads");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const progressFile = path.join(
    outDir,
    `${plan.chainId}-${plan.planHash.slice(0, 10)}-progress.json`,
  );
  type Rec = {
    step: number;
    nonce: number;
    hash: string;
    block: number;
    label: string;
    contractAddress: string | null;
  };
  const saved: Rec[] = existsSync(progressFile)
    ? JSON.parse(readFileSync(progressFile, "utf8"))
    : [];
  const records: Rec[] = [];
  const saveProgress = () =>
    writeFileSync(progressFile, `${JSON.stringify(records, null, 2)}\n`);
  const st0 = await readChainState(rpc, plan);
  const nonce0 =
    st0.nonceLatest ?? die("could not read the transaction count.");
  if (nonce0 < plan.startNonce)
    die(
      `the account's transaction count is ${nonce0}, below the plan's start ${plan.startNonce}.`,
    );
  const done = steps.filter((s) => s.nonce < nonce0).length;
  if (nonce0 > plan.startNonce) {
    if (done === 0 || steps[done - 1]!.nonce !== nonce0 - 1)
      die(
        `the transaction count ${nonce0} is past this plan's steps: the plan no longer matches. Make a new plan.`,
      );
    console.log(
      `\n${done} step(s) already on chain: checking each against the plan…`,
    );
    for (const s of steps.slice(0, done)) {
      const rec = saved.find(
        (r) => r.nonce === s.nonce && r.step === s.index + 1,
      );
      if (!rec)
        die(
          `transaction number ${s.nonce} (step ${s.index + 1}) was not sent by this script, so it cannot be checked here. ` +
            `Make a plan for the rest from the chain as it is now (contracts/script/deploy/plan.mjs --resume), which checks every step already on chain.`,
        );
      const r = await waitReceipt(rpc, rec.hash);
      const c = await confirmStep(rpc, plan, s, rec.hash, r as never).catch(
        (e) =>
          die(
            `step ${s.index + 1} on chain differs from the plan: ${(e as Error).message}`,
          ),
      );
      records.push({ ...rec, block: c.block });
      console.log(`  ✓ ${s.index + 1}  ${describeStep(s, plan)}`);
    }
  }

  const pre = preflight(
    plan,
    { ...st0, account: plan.deployer.toLowerCase() },
    done,
  );
  for (const c of pre)
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.label}: ${c.detail}`);
  if (pre.some((c) => !c.ok)) die("a pre-check failed. Nothing was sent.");

  const remaining = steps.slice(done);
  if (remaining.length) {
    const go = await ask(
      `\nSend the remaining ${remaining.length} step(s) to chain ${plan.chainId}? Type "send": `,
    );
    if (go.trim() !== "send") die("not confirmed. Nothing was sent.");
  }

  for (const s of remaining) {
    const n = s.index + 1;
    const label = describeStep(s, plan);
    // Never twice: confirmed and pending counts must both be this step's nonce.
    const [nl, np] = await Promise.all([
      q(rpc, "eth_getTransactionCount", [plan.deployer, "latest"]).then(num),
      q(rpc, "eth_getTransactionCount", [plan.deployer, "pending"])
        .then(num)
        .catch(() => null),
    ]);
    if (nl !== s.nonce || (np !== null && np !== s.nonce))
      die(
        `before step ${n} the transaction count is ${nl} (pending ${np ?? "?"}), the step needs ${s.nonce}. Something else used this account. Nothing more was sent.`,
      );
    const { gasLimit } = await estimateStep(rpc, plan, s);
    const target = s.kind === "create" ? ["--create", s.data] : [s.to!, s.data];
    process.stdout.write(`  … ${n}/${steps.length}  ${label}`);
    const out = await cast(
      [
        "send",
        "--value",
        BigInt(s.value).toString(),
        "--nonce",
        String(s.nonce),
        "--gas-limit",
        gasLimit.toString(),
        "--chain",
        String(plan.chainId),
        "--rpc-url",
        url,
        ...signer,
        "--async",
        ...target,
      ],
      password,
    ).catch((e) => die(`step ${n} was not sent: ${(e as Error).message}`));
    const hash =
      out.split(/\s+/).find((w) => /^0x[0-9a-fA-F]{64}$/.test(w)) ??
      die(
        `step ${n}: cast did not return a transaction hash ("${out.slice(0, 120)}").`,
      );
    const receipt = await waitReceipt(rpc, hash, { intervalMs: 1000 });
    const c = await confirmStep(rpc, plan, s, hash, receipt as never).catch(
      (e) => die((e as Error).message),
    );
    records.push({
      step: n,
      nonce: s.nonce,
      hash,
      block: c.block,
      label,
      contractAddress: s.expectedAddress,
    });
    saveProgress();
    process.stdout.write(`\r  ✓ ${n}/${steps.length}  ${label}  ${hash}\n`);
  }

  console.log("\nVerifying on chain…");
  let failed = 0;
  for (const ph of plan.phases) {
    for (const r of await verifyPhaseCode(rpc, ph))
      if (!r.ok)
        (failed++, console.log(`  ✗ code ${r.name} ${r.address}: ${r.reason}`));
    const checks = await runVerification(rpc, ph);
    const pass = checks.filter((c) => c.status === "pass").length;
    for (const c of checks.filter((c) => c.status !== "pass")) {
      if (c.status === "fail") failed++;
      console.log(`  ${c.status === "fail" ? "✗" : "!"} ${c.label}`);
    }
    console.log(`  phase ${ph.id}: ${pass}/${checks.length} checks pass`);
  }

  const file = buildDeploymentsFile(plan, records, new Date().toISOString());
  const outFile = path.join(
    outDir,
    `${plan.chainId}-${deploymentsFileName(plan)}`,
  );
  writeFileSync(outFile, `${JSON.stringify(file, null, 2)}\n`);
  console.log(`\nDeployments record: ${outFile}`);
  if (failed)
    die(
      `${failed} verification check(s) failed. Do not use these contracts before they are looked at.`,
    );
  console.log("Done: every step sent, checked and verified.");
}

main().catch((e) =>
  die(e instanceof StopError ? e.message : ((e as Error).stack ?? String(e))),
);
