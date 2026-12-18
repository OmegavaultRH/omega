#!/usr/bin/env python3
"""Generates contracts/src/vault/mldsa/MLDSAKeccak.sol (unrolled 4-way Keccak-f[1600] in Yul) and
contracts/src/vault/mldsa/MLDSANTT.sol (FIPS 204 NTT / inverse NTT with the twiddle table).

Written for OMEGA from FIPS 202 / FIPS 204 definitions. Run with `python3 -I` from any directory:
    python3 -I contracts/test/vault/scripts/gen_mldsa_tables.py
The script first checks its own Keccak model against hashlib's SHAKE128/256 and refuses to emit
code if they disagree.
"""
import hashlib
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, '..', '..', '..', 'src', 'vault', 'mldsa'))

M64 = (1 << 64) - 1

# ---------------------------------------------------------------- Keccak constants from FIPS 202


def rc_bit(t):
    if t % 255 == 0:
        return 1
    r = 0x80  # R = 10000000 (bit order: R[0] is MSB here)
    for _ in range(t % 255):
        r0 = 0
        r8 = r & 1
        # R = 0 || R ; then R[0]^=R[8], R[4]^=R[8], R[5]^=R[8], R[6]^=R[8]; truncate to 8 bits
        r9 = (r >> 1) | (r0 << 7)
        if r8:
            r9 ^= 0x80 | 0x08 | 0x04 | 0x02
        r = r9
    return (r >> 7) & 1


def round_constants():
    out = []
    for ir in range(24):
        rc = 0
        for j in range(7):
            if rc_bit(j + 7 * ir):
                rc |= 1 << ((1 << j) - 1)
        out.append(rc)
    return out


def rho_offsets():
    r = [[0] * 5 for _ in range(5)]
    x, y = 1, 0
    for t in range(24):
        r[x][y] = ((t + 1) * (t + 2) // 2) % 64
        x, y = y, (2 * x + 3 * y) % 5
    return r


RC = round_constants()
RHO = rho_offsets()


def rotl(v, n):
    n %= 64
    return ((v << n) | (v >> (64 - n))) & M64 if n else v


def keccak_f(A):
    # A[x + 5y]
    for ir in range(24):
        C = [A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20] for x in range(5)]
        Dd = [C[(x - 1) % 5] ^ rotl(C[(x + 1) % 5], 1) for x in range(5)]
        B = [0] * 25
        for x in range(5):
            for y in range(5):
                B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y] ^ Dd[x], RHO[x][y])
        A = [B[x + 5 * y] ^ ((~B[(x + 1) % 5 + 5 * y]) & B[(x + 2) % 5 + 5 * y]) for y in range(5) for x in range(5)]
        A = [A[i] & M64 for i in range(25)]
        A[0] ^= RC[ir]
    return A


def shake(data, rate, outlen):
    p = bytearray(data) + b'\x1f'
    while len(p) % rate:
        p.append(0)
    p[-1] |= 0x80
    A = [0] * 25
    for off in range(0, len(p), rate):
        for i in range(rate // 8):
            A[i] ^= int.from_bytes(p[off + 8 * i: off + 8 * i + 8], 'little')
        A = keccak_f(A)
    out = bytearray()
    while len(out) < outlen:
        for i in range(rate // 8):
            out += A[i].to_bytes(8, 'little')
        A = keccak_f(A)
    return bytes(out[:outlen])


def self_test():
    for msg in [b'', b'abc', bytes(range(200)), bytes(500)]:
        assert shake(msg, 168, 300) == hashlib.shake_128(msg).digest(300)
        assert shake(msg, 136, 300) == hashlib.shake_256(msg).digest(300)


# ---------------------------------------------------------------- Yul emitter

REP = sum(1 << (64 * i) for i in range(4))  # replicate a 64-bit lane into 4 sub-lanes
KS, KT, RCT, KD, MT = 0x100, 0x420, 0x740, 0xa40, 0xae0
# Rotation masks live in memory (MT) instead of PUSH32 literals: with optimizer_runs = 200 the legacy
# constant optimizer would otherwise rewrite hot 32-byte literals into CODECOPY sequences (~30 gas each).
ROT_NS = sorted({RHO[x][y] for x in range(5) for y in range(5) if RHO[x][y]} | {1})
KEND = MT + 64 * len(ROT_NS)


def lane(base, x, y):
    return hex(base + 32 * (x + 5 * y))


def rot_mask_values(n):
    lo = ((1 << n) - 1) * REP  # low n bits of each sub-lane
    hi = (M64 ^ ((1 << n) - 1)) * REP
    return hi, lo


def rot_masks(n):
    i = ROT_NS.index(n)
    return f'mload({hex(MT + 64 * i)})', f'mload({hex(MT + 64 * i + 32)})'


def emit_round(src, dst, rc_addr, ind):
    o = []
    p = ' ' * ind
    o.append(p + 'mstore(mload(0x00), mload(mload(0x00)))')
    o.append(p + '{')
    for x in range(5):
        o.append(p + f'    let c{x} := xor(xor(xor(xor(mload({lane(src, x, 0)}), mload({lane(src, x, 1)})), mload({lane(src, x, 2)})), mload({lane(src, x, 3)})), mload({lane(src, x, 4)}))')
    h1, l1 = rot_masks(1)
    for x in range(5):
        cm, cp = (x - 1) % 5, (x + 1) % 5
        o.append(p + f'    mstore({hex(KD + 32 * x)}, xor(c{cm}, or(and(shl(1, c{cp}), {h1}), and(shr(63, c{cp}), {l1}))))')
    o.append(p + '}')
    # Barrier: a store to an address the optimizer cannot resolve stops it from forwarding the theta
    # loads into the plane blocks (which would keep 25 values on the stack). It rewrites RCT[i] with
    # its own value, so it has no effect on the state.
    o.append(p + 'mstore(mload(0x00), mload(mload(0x00)))')
    for yp in range(5):
        o.append(p + '{')
        for xp in range(5):
            y = xp
            x = (xp + 3 * yp) % 5
            n = RHO[x][y]
            o.append(p + f'    let b{xp} := xor(mload({lane(src, x, y)}), mload({hex(KD + 32 * x)}))')
            if n:
                hi, lo = rot_masks(n)
                o.append(p + f'    b{xp} := or(and(shl({n}, b{xp}), {hi}), and(shr({64 - n}, b{xp}), {lo}))')
        for xp in range(5):
            v = f'xor(b{xp}, and(not(b{(xp + 1) % 5}), b{(xp + 2) % 5}))'
            if xp == 0 and yp == 0:
                v = f'xor({v}, mload({rc_addr}))'
            o.append(p + f'    mstore({lane(dst, xp, yp)}, {v})')
        o.append(p + '}')
    return o


def gen_keccak():
    lines = []
    lines.append('// SPDX-License-Identifier: MIT')
    lines.append('// GENERATED by contracts/test/vault/scripts/gen_mldsa_tables.py — do not edit by hand.')
    lines.append('pragma solidity 0.8.28;')
    lines.append('')
    lines.append('/// @title MLDSAKeccak')
    lines.append('/// @notice 4-way parallel Keccak-f[1600] (FIPS 202) for the OMEGA ML-DSA-65 verifier.')
    lines.append('/// @dev Each of the 25 state words holds lane (x, y) of four independent Keccak instances:')
    lines.append('///      instance i occupies bits [64i, 64i + 63]. All operations are bitwise per sub-lane, so the')
    lines.append('///      four instances never mix. The state lives at the fixed memory address KS (25 words) and')
    lines.append('///      KT is a second buffer used by alternating rounds. Callers MUST have reserved memory')
    lines.append('///      [0x100, MLDSA65.MEM_END) by raising the free memory pointer before any allocation.')
    lines.append('///      Own implementation written from FIPS 202; unaudited.')
    lines.append('library MLDSAKeccak {')
    lines.append(f'    uint256 internal constant KS = {hex(KS)};')
    lines.append(f'    uint256 internal constant KT = {hex(KT)};')
    lines.append(f'    uint256 internal constant RCT = {hex(RCT)};')
    lines.append(f'    uint256 internal constant KD = {hex(KD)}; // theta D values (5 words)')
    lines.append(f'    uint256 internal constant MT = {hex(MT)}; // rotation masks (2 words per rotation amount)')
    lines.append(f'    uint256 internal constant KEND = {hex(KEND)}; // end of the Keccak memory region')
    lines.append('')
    lines.append('    /// @dev Writes the 24 round constants (replicated to 4 sub-lanes) to RCT and the rotation masks to')
    lines.append('    ///      MT. Call once per verify, after reserving memory.')
    lines.append('    function init() internal pure {')
    lines.append('        assembly {')
    for i, rc in enumerate(RC):
        lines.append(f'            mstore({hex(RCT + 32 * i)}, {hex(rc * REP)})')
    for i, n in enumerate(ROT_NS):
        hi, lo = rot_mask_values(n)
        lines.append(f'            mstore({hex(MT + 64 * i)}, {hex(hi)}) // rot {n}: high mask')
        lines.append(f'            mstore({hex(MT + 64 * i + 32)}, {hex(lo)})')
    lines.append('        }')
    lines.append('    }')
    lines.append('')
    lines.append('    /// @dev Keccak-f[1600] on the four packed instances at KS (24 rounds, 2 per loop iteration).')
    lines.append('    function permute() internal pure {')
    lines.append('        assembly {')
    lines.append('            // round-constant pointer kept in scratch slot 0x00 to stay within 16 stack slots')
    lines.append(f'            mstore(0x00, {hex(RCT)})')
    lines.append(f'            for {{}} lt(mload(0x00), {hex(RCT + 32 * 24)}) {{ mstore(0x00, add(mload(0x00), 0x40)) }} {{')
    lines.append('                {')
    lines += emit_round(KS, KT, 'mload(0x00)', 20)
    lines.append('                }')
    lines.append('                {')
    lines += emit_round(KT, KS, 'add(mload(0x00), 0x20)', 20)
    lines.append('                }')
    lines.append('            }')
    lines.append('        }')
    lines.append('    }')
    lines.append('}')
    return '\n'.join(lines) + '\n'


# ---------------------------------------------------------------- FIPS 204 zetas

Q = 8380417


def brv8(k):
    return int('{:08b}'.format(k)[::-1], 2)


ZT = 0x1360  # must match MLDSA65.ZT
BIG = Q << 40  # lazy-subtraction offset for the inverse NTT (> any intermediate value, see MLDSA65)


def zeta_table():
    z = [pow(1753, brv8(k), Q) for k in range(256)]
    assert z[0] == 1 and z[1] == 4808194  # FIPS 204 Appendix B: zetas[1] = 4808194
    return z


def zload(idx_expr):
    return f'shr(224, mload(add({hex(ZT)}, shl(2, {idx_expr}))))'


def gen_ntt():
    z = zeta_table()
    L = ['// SPDX-License-Identifier: MIT',
         '// GENERATED by contracts/test/vault/scripts/gen_mldsa_tables.py — do not edit by hand.',
         'pragma solidity 0.8.28;', '',
         '/// @title MLDSANTT',
         '/// @notice FIPS 204 NTT (Algorithm 41) and inverse NTT (Algorithm 42, without the final 256^-1',
         '///         scaling) over Z_q[X]/(X^256 + 1), q = 8380417, two layers merged per pass (radix-4).',
         '/// @dev Polynomials are 256 consecutive 32-byte words. Twiddles zetas[k] = 1753^brv8(k) mod q are read',
         '///      from the 1,024-byte table at ZT (4 bytes per entry) written by loadZetas(). EVM MULMOD reduces',
         '///      every product exactly; additions are lazy:',
         '///      - ntt: inputs < 2q give outputs < 10q (each layer adds < q).',
         '///      - intt: inputs < 2^52 give outputs < 2^60; the subtraction uses BIG = q * 2^40 > 2^59.',
         '///      Own implementation written from FIPS 204; unaudited.',
         'library MLDSANTT {',
         f'    uint256 internal constant ZT = {hex(ZT)};', '',
         '    /// @dev Writes the zetas table to ZT. Memory at ZT must be reserved by the caller.',
         '    function loadZetas() internal pure {',
         '        assembly {']
    for w in range(32):
        v = 0
        for k in range(8):
            v = (v << 32) | z[8 * w + k]
        L.append(f'            mstore({hex(ZT + 32 * w)}, {hex(v)})')
    L += ['        }', '    }', '',
          '    /// @dev In-place forward NTT of the polynomial at `p`.',
          '    function ntt(uint256 p) internal pure {',
          '        assembly {',
          '            let pe := add(p, 0x2000)']
    for Lel in (128, 32, 8, 2):
        lb, hb, blk, zb = Lel * 32, Lel * 16, Lel * 64, 128 // Lel
        body = [
            'let x0 := mload(a)',
            f'let x1 := mload(add(a, {hex(hb)}))',
            f'let x2 := mload(add(a, {hex(lb)}))',
            f'let x3 := mload(add(a, {hex(lb + hb)}))',
            f'let t0 := mulmod(z1, x2, {Q})',
            f'let t1 := mulmod(z1, x3, {Q})',
            f'let y1 := add(x1, t1)',
            f'let y3 := sub(add(x1, {Q}), t1)',
            f'let y0 := add(x0, t0)',
            f'let y2 := sub(add(x0, {Q}), t0)',
            f'let u := mulmod(z2a, y1, {Q})',
            f'mstore(add(a, {hex(hb)}), sub(add(y0, {Q}), u))',
            'mstore(a, add(y0, u))',
            f'let v := mulmod(z2b, y3, {Q})',
            f'mstore(add(a, {hex(lb + hb)}), sub(add(y2, {Q}), v))',
            f'mstore(add(a, {hex(lb)}), add(y2, v))',
        ]
        L += ['            {',
              '                let g := 0',
              f'                for {{ let st := p }} lt(st, pe) {{ st := add(st, {hex(blk)}) }} {{',
              f'                    let z1 := {zload(f"add({zb}, g)")}',
              f'                    let z2a := {zload(f"add({2 * zb}, shl(1, g))")}',
              f'                    let z2b := {zload(f"add({2 * zb + 1}, shl(1, g))")}']
        if Lel == 2:  # one butterfly quadruple per block: no inner loop
            L += ['                    let a := st'] + ['                    ' + x for x in body]
        else:
            L += [f'                    let e := add(st, {hex(hb)})',
                  '                    for { let a := st } lt(a, e) { a := add(a, 0x20) } {']
            L += ['                        ' + x for x in body]
            L += ['                    }']
        L += ['                    g := add(g, 1)',
              '                }',
              '            }']
    L += ['        }', '    }', '',
          '    /// @dev In-place inverse NTT of the polynomial at `p`, without the 256^-1 scaling.',
          '    function intt(uint256 p) internal pure {',
          '        assembly {',
          '            let pe := add(p, 0x2000)']
    for Lel in (1, 4, 16, 64):
        lb = Lel * 32
        body = [
            'let x0 := mload(a)',
            f'let x1 := mload(add(a, {hex(lb)}))',
            f'let x2 := mload(add(a, {hex(2 * lb)}))',
            f'let x3 := mload(add(a, {hex(3 * lb)}))',
            f'let y1 := mulmod(za, sub(add(x0, {hex(BIG)}), x1), {Q})',
            'let y0 := add(x0, x1)',
            f'let y3 := mulmod(zb, sub(add(x2, {hex(BIG)}), x3), {Q})',
            'let y2 := add(x2, x3)',
            'mstore(a, add(y0, y2))',
            f'mstore(add(a, {hex(2 * lb)}), mulmod(zc, sub(add(y0, {hex(BIG)}), y2), {Q}))',
            f'mstore(add(a, {hex(lb)}), add(y1, y3))',
            f'mstore(add(a, {hex(3 * lb)}), mulmod(zc, sub(add(y1, {hex(BIG)}), y3), {Q}))',
        ]
        L += ['            {',
              '                let g := 0',
              f'                for {{ let st := p }} lt(st, pe) {{ st := add(st, {hex(4 * lb)}) }} {{',
              f'                    let za := sub({Q}, {zload(f"sub({256 // Lel - 1}, shl(1, g))")})',
              f'                    let zb := sub({Q}, {zload(f"sub({256 // Lel - 2}, shl(1, g))")})',
              f'                    let zc := sub({Q}, {zload(f"sub({128 // Lel - 1}, g)")})']
        if Lel == 1:
            L += ['                    let a := st'] + ['                    ' + x for x in body]
        else:
            L += [f'                    let e := add(st, {hex(lb)})',
                  '                    for { let a := st } lt(a, e) { a := add(a, 0x20) } {']
            L += ['                        ' + x for x in body]
            L += ['                    }']
        L += ['                    g := add(g, 1)',
              '                }',
              '            }']
    L += ['        }', '    }', '}']
    return '\n'.join(L) + '\n'


if __name__ == '__main__':
    self_test()
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, 'MLDSAKeccak.sol'), 'w') as f:
        f.write(gen_keccak())
    with open(os.path.join(OUT, 'MLDSANTT.sol'), 'w') as f:
        f.write(gen_ntt())
    print('ok: wrote MLDSAKeccak.sol and MLDSANTT.sol to', OUT, file=sys.stderr)
