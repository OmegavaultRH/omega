// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {OmegaVault} from "../../src/vault/OmegaVault.sol";
import {OmegaVaultFactory} from "../../src/vault/OmegaVaultFactory.sol";
import {OmegaVaultTypes as T} from "../../src/vault/OmegaVaultTypes.sol";
import {MLDSA65Verifier} from "../../src/vault/MLDSA65Verifier.sol";
import {IPQVerifier} from "../../src/vault/IPQVerifier.sol";
import {ForkBlocks} from "../utils/ForkBlocks.sol";

interface IERC20F {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

interface IWETHF is IERC20F {
    function deposit() external payable;
}

interface ISwapRouter02F {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IPoolF {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
}

interface INPMF {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    function factory() external view returns (address);
    function WETH9() external view returns (address);
    function ownerOf(uint256) external view returns (address);
    function mint(MintParams calldata) external payable returns (uint256, uint128, uint256, uint256);
    function decreaseLiquidity(DecreaseLiquidityParams calldata) external payable returns (uint256, uint256);
    function collect(CollectParams calldata) external payable returns (uint256, uint256);
    function burn(uint256) external payable;
    function sweepToken(address token, uint256 amountMinimum, address recipient) external payable;
    function approve(address, uint256) external;
    function setApprovalForAll(address, bool) external;
    function transferFrom(address, address, uint256) external;
    function safeTransferFrom(address, address, uint256) external;
    function permit(address spender, uint256 tokenId, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external payable;
    function positions(uint256)
        external
        view
        returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128);
}

/// @title Protected liquidity on a LOCAL anvil fork of Robinhood Chain (4663) — real Uniswap v3, real ML-DSA-65.
/// @notice Opt-in. Runs only when OMEGA_FORK_RPC points at a local anvil fork of 4663, e.g.
///           anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8845
///           OMEGA_FORK_RPC=http://127.0.0.1:8845 forge test --match-path test/fork/ProtectedLiquidityFork.t.sol --ffi -vv
///         Everything happens in forge's in-memory EVM on top of the fork (vm.prank / vm.deal); nothing is signed
///         for or sent to a real network. ML-DSA-65 keys are TEST keys derived from public seed strings
///         (script/deploy/mldsa-testkey.mjs); signatures are verified by a freshly deployed MLDSA65Verifier.
///         The real NonfungiblePositionManager, WETH/USDG 0.05 % pool and SwapRouter02 are used unchanged.
contract ProtectedLiquidityForkTest is Test {
    address internal constant NPM = 0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3;
    address internal constant V3_FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address internal constant ROUTER = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant POOL = 0x69BfaF19C9f377BB306a89aEd9F6B07e2c1a8d9a; // WETH/USDG 500
    uint128 internal constant MAX = type(uint128).max;
    bytes32 internal constant CHALLENGE = keccak256("protected-liquidity-fork-challenge");

    bool internal active;
    OmegaVault internal vault;
    bytes internal devicePk;
    address internal user = makeAddr("lp-user-classical-wallet");
    address internal relayer = makeAddr("relayer");
    uint256 internal tokenId;

    modifier onlyFork() {
        if (!active) {
            vm.skip(true);
            return;
        }
        _;
    }

    // ------------------------------------------------------------------ setup: vault + real position

    function _ffi(string memory cmd, string memory label, bytes32 digest) internal returns (bytes memory) {
        string[] memory a = new string[](digest == bytes32(0) ? 4 : 5);
        a[0] = "node";
        a[1] = "script/deploy/mldsa-testkey.mjs";
        a[2] = cmd;
        a[3] = label;
        if (digest != bytes32(0)) a[4] = vm.toString(digest);
        return vm.ffi(a);
    }

    function setUp() public {
        string memory rpc = vm.envOr("OMEGA_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        ForkBlocks.select(rpc, 4663);
        require(block.chainid == 4663, "expects a fork of chain 4663");
        active = true;
        // the NPM from packages/chain really is the v3 periphery of the v3 factory used everywhere else
        assertEq(INPMF(NPM).factory(), V3_FACTORY, "NPM.factory()");
        assertEq(INPMF(NPM).WETH9(), WETH, "NPM.WETH9()");

        MLDSA65Verifier verifier = new MLDSA65Verifier();
        OmegaVaultFactory f = new OmegaVaultFactory(IPQVerifier(address(verifier)));
        devicePk = _ffi("pk", "lp-device", bytes32(0));
        bytes memory recPk = _ffi("pk", "lp-recovery", bytes32(0));
        bytes32 dkh = keccak256(devicePk);
        bytes32 rkh = keccak256(recPk);
        address predicted = f.predictVault(dkh, rkh, 7 days, bytes32("lp-fork"));
        OmegaVaultFactory.CreateParams memory p;
        p.device = T.KeyProof(devicePk, _ffi("sign", "lp-device", T.possessionDigest(predicted, T.ROLE_DEVICE, dkh, CHALLENGE)));
        p.recovery = T.KeyProof(recPk, _ffi("sign", "lp-recovery", T.possessionDigest(predicted, T.ROLE_RECOVERY, rkh, CHALLENGE)));
        p.challengeHash = CHALLENGE;
        p.recoveryDelay = 7 days;
        p.userSalt = bytes32("lp-fork");
        vault = OmegaVault(payable(f.createVault(p)));
        vm.deal(address(vault), 0.01 ether); // for relayer fees

        // the user's classical wallet gets WETH and USDG through the real pool, then mints a real position
        vm.deal(user, 3 ether);
        vm.startPrank(user);
        IWETHF(WETH).deposit{value: 2 ether}();
        IWETHF(WETH).approve(ROUTER, type(uint256).max);
        ISwapRouter02F(ROUTER).exactInputSingle(ISwapRouter02F.ExactInputSingleParams(WETH, USDG, 500, user, 1 ether, 0, 0));
        IWETHF(WETH).approve(NPM, type(uint256).max);
        IERC20F(USDG).approve(NPM, type(uint256).max);
        (, int24 tick,,,,,) = IPoolF(POOL).slot0();
        int24 lower = (tick / 10) * 10 - 1000;
        int24 upper = (tick / 10) * 10 + 1000;
        uint128 liq;
        (tokenId, liq,,) = INPMF(NPM).mint(
            INPMF.MintParams(
                WETH, USDG, 500, lower, upper, 0.5 ether, IERC20F(USDG).balanceOf(user), 0, 0, user, block.timestamp + 600
            )
        );
        // the user moves the position into the vault (safeTransferFrom -> OmegaVault.onERC721Received)
        INPMF(NPM).safeTransferFrom(user, address(vault), tokenId);
        vm.stopPrank();
        assertEq(INPMF(NPM).ownerOf(tokenId), address(vault));
        assertGt(liq, 0);
        emit log_named_uint("fork block", block.number);
        emit log_named_uint("position tokenId (real NPM)", tokenId);
        emit log_named_uint("position liquidity", liq);
    }

    // ------------------------------------------------------------------ helpers

    function _liquidity() internal view returns (uint128 l) {
        (,,,,,,, l,,,,) = INPMF(NPM).positions(tokenId);
    }

    function _action(address to, T.LpWithdraw memory p) internal view returns (T.Action memory a) {
        a.actionType = T.LP_WITHDRAW;
        a.deviceKeyHash = keccak256(devicePk);
        a.asset = NPM;
        a.amount = tokenId;
        a.recipient = to;
        a.dataHash = keccak256(abi.encode(T.LP_WITHDRAW_TYPEHASH, p));
        a.nonce = vault.nonce();
        a.expiry = uint64(block.timestamp + 15 minutes);
    }

    function _sign(T.Action memory a, uint256 fee) internal returns (T.Auth memory) {
        return T.Auth(devicePk, _ffi("sign", "lp-device", vault.actionDigest(a)), fee);
    }

    function _cp(T.Action memory a) internal pure returns (T.Action memory) {
        return abi.decode(abi.encode(a), (T.Action));
    }

    function _cpt(T.LpWithdraw memory p) internal pure returns (T.LpWithdraw memory) {
        return abi.decode(abi.encode(p), (T.LpWithdraw));
    }

    /// Exact amounts a decrease of `l` would return right now (simulated as the vault, then rolled back).
    function _quoteDecrease(uint128 l) internal returns (uint256 a0, uint256 a1) {
        uint256 snap = vm.snapshotState();
        vm.prank(address(vault));
        (a0, a1) = INPMF(NPM).decreaseLiquidity(INPMF.DecreaseLiquidityParams(tokenId, l, 0, 0, block.timestamp));
        vm.revertToState(snap);
    }

    function _swapBothWays() internal {
        address trader = makeAddr("trader");
        vm.deal(trader, 2 ether);
        vm.startPrank(trader);
        IWETHF(WETH).deposit{value: 1 ether}();
        IWETHF(WETH).approve(ROUTER, type(uint256).max);
        IERC20F(USDG).approve(ROUTER, type(uint256).max);
        uint256 out = ISwapRouter02F(ROUTER).exactInputSingle(
            ISwapRouter02F.ExactInputSingleParams(WETH, USDG, 500, trader, 0.2 ether, 0, 0)
        );
        ISwapRouter02F(ROUTER).exactInputSingle(ISwapRouter02F.ExactInputSingleParams(USDG, WETH, 500, trader, out, 0, 0));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ tests

    /// Nobody but the vault (and only with a device signature) can touch the position: the previous owner, a
    /// relayer and a stranger are all refused by the real NPM; NPM `permit` needs EIP-1271 from the vault, which it
    /// does not implement; EXECUTE cannot be pointed at the exit selectors.
    function test_fork_onlyTheVaultCanTouchThePosition() public onlyFork {
        address[3] memory who = [user, relayer, makeAddr("stranger")];
        for (uint256 i; i < who.length; i++) {
            vm.startPrank(who[i]);
            vm.expectRevert(bytes("Not approved"));
            INPMF(NPM).decreaseLiquidity(INPMF.DecreaseLiquidityParams(tokenId, 1, 0, 0, block.timestamp));
            vm.expectRevert(bytes("Not approved"));
            INPMF(NPM).collect(INPMF.CollectParams(tokenId, who[i], MAX, MAX));
            vm.expectRevert(bytes("Not approved"));
            INPMF(NPM).burn(tokenId);
            vm.expectRevert();
            INPMF(NPM).transferFrom(address(vault), who[i], tokenId);
            vm.expectRevert();
            INPMF(NPM).safeTransferFrom(address(vault), who[i], tokenId);
            vm.expectRevert();
            INPMF(NPM).approve(who[i], tokenId);
            vm.expectRevert();
            INPMF(NPM).permit(who[i], tokenId, block.timestamp + 1, 27, bytes32(uint256(1)), bytes32(uint256(2)));
            vm.stopPrank();
        }
        // a device-signed attempt to allowlist decreaseLiquidity for EXECUTE is refused before the verifier runs
        T.Action memory a;
        a.actionType = T.SET_CALL_PERMISSION;
        a.deviceKeyHash = keccak256(devicePk);
        a.target = NPM;
        a.extra = bytes32(bytes4(0x0c49ccbe));
        a.amount = 1;
        a.nonce = vault.nonce();
        a.expiry = uint64(block.timestamp + 600);
        T.Auth memory au = _sign(a, 0);
        vm.expectRevert(OmegaVault.ForbiddenSelector.selector);
        vault.setCallPermission(a, au);
        assertEq(INPMF(NPM).ownerOf(tokenId), address(vault));
        assertEq(vault.nonce(), 0);
    }

    /// Decrease + collect with a real ML-DSA-65 authorization; every tampered field (action or terms) reverts with
    /// the same signature; replay reverts; the exact signed amounts arrive in the vault.
    function test_fork_decreaseCollect_onlyWithValidSignature_everyTamperReverts() public onlyFork {
        _swapBothWays(); // accrue real swap fees on the position
        uint128 half = _liquidity() / 2;
        (uint256 q0, uint256 q1) = _quoteDecrease(half);
        T.LpWithdraw memory p = T.LpWithdraw(half, q0, q1, block.timestamp + 10 minutes, MAX, MAX, false);
        T.Action memory a = _action(address(vault), p);
        T.Auth memory au = _sign(a, 0);
        _tamperAction(a, au, p);
        _tamperTerms(a, au, p);
        _tamperSignature(a, au, p);
        assertEq(vault.nonce(), 0, "no failed attempt consumed the nonce");
        assertEq(INPMF(NPM).ownerOf(tokenId), address(vault));

        // the untampered payload, submitted by anyone
        _executeAndCheck(a, au, p, q0, q1);
        // replay of the executed payload
        vm.expectRevert(OmegaVault.BadNonce.selector);
        vault.withdrawLiquidity(a, au, p);
    }

    function _executeAndCheck(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p, uint256 q0, uint256 q1)
        internal
    {
        uint256 w0 = IERC20F(WETH).balanceOf(address(vault));
        uint256 u0 = IERC20F(USDG).balanceOf(address(vault));
        uint128 before = _liquidity();
        vm.prank(relayer);
        uint256 g = gasleft();
        (uint256 c0, uint256 c1) = vault.withdrawLiquidity(a, au, p);
        g = g - gasleft();
        assertEq(_liquidity(), before - p.liquidity);
        assertGe(c0, q0);
        assertGe(c1, q1);
        assertEq(IERC20F(WETH).balanceOf(address(vault)) - w0, c0, "WETH landed in the vault");
        assertEq(IERC20F(USDG).balanceOf(address(vault)) - u0, c1, "USDG landed in the vault");
        assertEq(INPMF(NPM).ownerOf(tokenId), address(vault), "position stays in the vault");
        assertEq(vault.nonce(), 1);
        emit log_named_uint("LP_WITHDRAW decrease+collect gas (real ML-DSA-65 verify + real NPM)", g);
        emit log_named_uint("WETH collected (principal + fees)", c0);
        emit log_named_uint("USDG collected (principal + fees)", c1);
    }

    /// Action fields: all inside the ML-DSA-signed digest.
    function _tamperAction(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p) internal {
        T.Action memory x = _cp(a);
        x.recipient = makeAddr("thief");
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "recipient");
        x = _cp(a);
        x.amount = tokenId - 1;
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "tokenId");
        x = _cp(a);
        x.asset = POOL; // another contract posing as the position manager
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "position manager");
        x = _cp(a);
        x.expiry += 1;
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "expiry");
        x = _cp(a);
        x.maxFee = 0.001 ether;
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "maxFee");
        x = _cp(a);
        x.feeRecipient = makeAddr("thief");
        _refuse(x, au, p, OmegaVault.InvalidSignature.selector, "feeRecipient");
        x = _cp(a);
        x.nonce += 1;
        _refuse(x, au, p, OmegaVault.BadNonce.selector, "nonce");
        x = _cp(a);
        x.deviceKeyHash = keccak256("other key");
        _refuse(x, au, p, OmegaVault.KeyMismatch.selector, "deviceKeyHash");
        x = _cp(a);
        x.actionType = T.TRANSFER_NFT;
        _refuse(x, au, p, OmegaVault.WrongActionType.selector, "actionType");
        _refuse(a, T.Auth(devicePk, au.signature, 1), p, OmegaVault.FeeTooHigh.selector, "fee above maxFee");
        uint256 cid = block.chainid;
        vm.chainId(46630);
        _refuse(a, au, p, OmegaVault.InvalidSignature.selector, "chain id");
        vm.chainId(cid);
    }

    /// Terms: bound through dataHash.
    function _tamperTerms(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p) internal {
        T.LpWithdraw memory q = _cpt(p);
        q.liquidity += 1;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "liquidity");
        q = _cpt(p);
        q.amount0Min = 0;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "amount0Min");
        q = _cpt(p);
        q.amount1Min = 0;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "amount1Min");
        q = _cpt(p);
        q.deadline += 1;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "deadline");
        q = _cpt(p);
        q.amount0Max = 1;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "amount0Max");
        q = _cpt(p);
        q.amount1Max = 1;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "amount1Max");
        q = _cpt(p);
        q.burn = true;
        _refuse(a, au, q, OmegaVault.TermsMismatch.selector, "burn");
        // tampered terms with a recomputed, matching dataHash: now the signature fails
        q = _cpt(p);
        q.amount0Min = 0;
        q.amount1Min = 0;
        T.Action memory x = _cp(a);
        x.dataHash = keccak256(abi.encode(T.LP_WITHDRAW_TYPEHASH, q));
        _refuse(x, au, q, OmegaVault.InvalidSignature.selector, "terms + recomputed dataHash");
    }

    function _tamperSignature(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p) internal {
        bytes memory flipped = bytes.concat(au.signature);
        flipped[1000] ^= 0x01;
        _refuse(a, T.Auth(devicePk, flipped, 0), p, OmegaVault.InvalidSignature.selector, "signature bit flip");
        bytes memory recPk = _ffi("pk", "lp-recovery", bytes32(0));
        _refuse(
            a,
            T.Auth(recPk, _ffi("sign", "lp-recovery", vault.actionDigest(a)), 0),
            p,
            OmegaVault.KeyMismatch.selector,
            "recovery key signs a device action"
        );
    }

    function _refuse(T.Action memory a, T.Auth memory au, T.LpWithdraw memory p, bytes4 err, string memory what)
        internal
    {
        vm.prank(relayer);
        vm.expectRevert(err);
        vault.withdrawLiquidity(a, au, p);
        emit log_named_string("refused", what);
    }

    /// Fees only, to an explicit signed recipient, paying the relayer from the vault; then a full exit that burns
    /// the position; then nothing is left in the NPM for this tokenId.
    function test_fork_feesToExplicitRecipient_thenFullExitAndBurn() public onlyFork {
        _swapBothWays();
        address alice = makeAddr("alice-cold-wallet");
        T.LpWithdraw memory fees = T.LpWithdraw(0, 0, 0, 0, MAX, MAX, false);
        T.Action memory a = _action(alice, fees);
        a.maxFee = 0.001 ether;
        T.Auth memory au = _sign(a, 0.0005 ether);
        uint256 r0 = relayer.balance;
        vm.prank(relayer);
        (uint256 f0, uint256 f1) = vault.withdrawLiquidity(a, au, fees);
        assertTrue(f0 > 0 || f1 > 0, "real swap fees collected");
        assertEq(IERC20F(WETH).balanceOf(alice), f0);
        assertEq(IERC20F(USDG).balanceOf(alice), f1);
        assertEq(relayer.balance - r0, 0.0005 ether);
        emit log_named_uint("fees collected to explicit recipient: WETH", f0);
        emit log_named_uint("fees collected to explicit recipient: USDG", f1);

        uint128 all = _liquidity();
        (uint256 q0, uint256 q1) = _quoteDecrease(all);
        T.LpWithdraw memory exit_ = T.LpWithdraw(all, q0, q1, block.timestamp + 10 minutes, MAX, MAX, true);
        a = _action(address(vault), exit_);
        au = _sign(a, 0);
        vault.withdrawLiquidity(a, au, exit_);
        vm.expectRevert(); // burned: ERC721 owner query for nonexistent token
        INPMF(NPM).ownerOf(tokenId);
        assertGe(IERC20F(WETH).balanceOf(address(vault)), q0);
        assertGe(IERC20F(USDG).balanceOf(address(vault)), q1);
    }

    /// Why recipient 0 is refused: with the real NPM, collect(recipient = 0) leaves the tokens in the NPM, and
    /// anyone can take them with sweepToken. The vault refuses recipient 0 and recipient = NPM before signing
    /// is even checked.
    function test_fork_recipientZeroWouldBeSweepable_vaultRefusesIt() public onlyFork {
        // demonstrate on a position the user still owns directly (not protected)
        vm.startPrank(user);
        (uint256 t2,,,) = INPMF(NPM).mint(
            INPMF.MintParams(WETH, USDG, 500, -887270, 887270, 0.1 ether, IERC20F(USDG).balanceOf(user), 0, 0, user, block.timestamp + 600)
        );
        (,,,,,,, uint128 l2,,,,) = INPMF(NPM).positions(t2);
        INPMF(NPM).decreaseLiquidity(INPMF.DecreaseLiquidityParams(t2, l2, 0, 0, block.timestamp));
        uint256 npmWeth0 = IERC20F(WETH).balanceOf(NPM);
        INPMF(NPM).collect(INPMF.CollectParams(t2, address(0), MAX, MAX));
        vm.stopPrank();
        uint256 stranded = IERC20F(WETH).balanceOf(NPM) - npmWeth0;
        assertGt(stranded, 0, "tokens stranded in the NPM");
        address sweeper = makeAddr("sweeper");
        vm.prank(sweeper);
        INPMF(NPM).sweepToken(WETH, 0, sweeper);
        assertGe(IERC20F(WETH).balanceOf(sweeper), stranded, "anyone swept them");

        T.LpWithdraw memory fees = T.LpWithdraw(0, 0, 0, 0, MAX, MAX, false);
        T.Action memory a = _action(address(0), fees);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.withdrawLiquidity(a, T.Auth(devicePk, new bytes(3309), 0), fees);
        a = _action(NPM, fees);
        vm.expectRevert(OmegaVault.InvalidRecipient.selector);
        vault.withdrawLiquidity(a, T.Auth(devicePk, new bytes(3309), 0), fees);
    }

    /// The position itself leaves the vault only through TRANSFER_NFT (type 9), also ML-DSA-signed.
    function test_fork_positionTransferOut_onlyWithSignature() public onlyFork {
        T.Action memory a;
        a.actionType = T.TRANSFER_NFT;
        a.deviceKeyHash = keccak256(devicePk);
        a.asset = NPM;
        a.amount = tokenId;
        a.recipient = user;
        a.nonce = vault.nonce();
        a.expiry = uint64(block.timestamp + 600);
        T.Auth memory au = _sign(a, 0);
        T.Action memory x = _cp(a);
        x.recipient = makeAddr("thief");
        vm.expectRevert(OmegaVault.InvalidSignature.selector);
        vault.transferNft(x, au);
        vault.transferNft(a, au);
        assertEq(INPMF(NPM).ownerOf(tokenId), user);
        console2.log("position returned to the user's wallet with a real ML-DSA-65 authorization");
    }
}
