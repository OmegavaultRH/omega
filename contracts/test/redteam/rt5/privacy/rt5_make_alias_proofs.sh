#!/usr/bin/env bash
# Rebuilds rt5_alias_proofs.json: copies snarkjs 0.7.6 build/main.cjs to a temp dir, patches the PLONK prover so the
# Fiat-Shamir transcript absorbs public signal IDX as the 32-byte value (x + r), and proves the honest ragequit witness.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; C="$HERE/../../../../circuits"; T="$(mktemp -d)"
cp "$C/node_modules/snarkjs/build/main.cjs" "$T/snarkjs_patched.cjs"; cp "$HERE/rt5_forge_alias.cjs" "$T/forge_alias.cjs"
python3 - "$T/snarkjs_patched.cjs" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
old="""        for (let i = 0; i < zkey.nPublic; i++) {
            transcript.addScalar(buffers.A.slice(i * n8r, i * n8r + n8r));
        }"""
new="""        for (let i = 0; i < zkey.nPublic; i++) {
            if (globalThis.__ALIAS && globalThis.__ALIAS.idx === i) transcript.data.push({type: 2, data: null, raw: globalThis.__ALIAS.raw});
            else transcript.addScalar(buffers.A.slice(i * n8r, i * n8r + n8r));
        }"""
assert s.count(old)==1; s=s.replace(old,new)
old2="                this.Fr.toRprBE(buffer, offset, this.data[i].data);"
new2="                if (this.data[i].raw) buffer.set(this.data[i].raw, offset); else\n" + old2
assert s.count(old2)==1; open(p,'w').write(s.replace(old2,new2))
PY
NODE_PATH="$C/node_modules" node "$T/forge_alias.cjs" "$HERE/rt5_alias_proofs.json"
