#!/usr/bin/env python3
"""Converts the committed ML-DSA-65 vectors (contracts/stylus/mldsa-verifier/vectors/) into
Foundry-readable JSON (0x-prefixed hex) under contracts/test/vault/vectors/, and generates SHAKE128/256
known-answer vectors with Python's hashlib (FIPS 202 reference outputs).

Run:  python3 -I contracts/test/vault/scripts/convert_vectors.py
"""
import hashlib
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACTS = os.path.normpath(os.path.join(HERE, '..', '..', '..'))
SRC = os.path.join(CONTRACTS, 'stylus', 'mldsa-verifier', 'vectors')
DST = os.path.join(CONTRACTS, 'test', 'vault', 'vectors')


def hx(s):
    return '0x' + s.lower()


def main():
    os.makedirs(DST, exist_ok=True)
    acvp = json.load(open(os.path.join(SRC, 'acvp-mldsa65-sigver-external-pure.json')))
    out = {
        'source': 'contracts/stylus/mldsa-verifier/vectors/acvp-mldsa65-sigver-external-pure.json',
        'upstream': acvp['source'],
        'upstreamSha256': acvp['sourceSha256'],
        'note': 'NIST ACVP ML-DSA-sigVer-FIPS204 testGroup 3 (ML-DSA-65, external, pure). Hex re-encoded only.',
        'count': len(acvp['tests']),
        'tests': [
            {
                'tcId': t['tcId'],
                'testPassed': t['testPassed'],
                'reason': t['reason'],
                'pk': hx(t['pk']),
                'message': hx(t['message']),
                'context': hx(t['context']),
                'signature': hx(t['signature']),
            }
            for t in acvp['tests']
        ],
    }
    json.dump(out, open(os.path.join(DST, 'mldsa65-acvp-pure.json'), 'w'), indent=1)

    noble = json.load(open(os.path.join(SRC, 'noble-mldsa65.json')))
    out = {
        'source': 'contracts/stylus/mldsa-verifier/vectors/noble-mldsa65.json',
        'generator': noble['generator'],
        'note': 'TEST KEYS ONLY. Hex re-encoded only. expected already includes the OMEGA 1024-byte message bound.',
        'omegaContext': hx(noble['omegaContextHex']),
        'count': len(noble['vectors']),
        'vectors': [
            {
                'id': v['id'],
                'note': v['note'],
                'expected': v['expected'],
                'pk': hx(v['pk']),
                'msg': hx(v['msg']),
                'sig': hx(v['sig']),
                'ctx': hx(v['ctx']),
            }
            for v in noble['vectors']
        ],
        'keys': [{k: hx(v) for k, v in key.items()} for key in noble['keys']],
    }
    json.dump(out, open(os.path.join(DST, 'mldsa65-noble.json'), 'w'), indent=1)

    # SHAKE known answers. Lengths straddle both rates (136 / 168) and multi-block squeezes.
    shake = []
    lens = [0, 1, 7, 8, 31, 32, 33, 34, 48, 64, 100, 134, 135, 136, 137, 167, 168, 169, 271, 272, 273, 335, 336, 337, 500, 1952]
    for n in lens:
        msg = bytes((i * 7 + n * 13 + 1) & 0xFF for i in range(n))
        shake.append({
            'msg': '0x' + msg.hex(),
            'shake128': '0x' + hashlib.shake_128(msg).hexdigest(400),
            'shake256': '0x' + hashlib.shake_256(msg).hexdigest(400),
        })
    json.dump({'generator': 'python hashlib.shake_128/shake_256, 400-byte outputs', 'count': len(shake), 'vectors': shake},
              open(os.path.join(DST, 'shake.json'), 'w'), indent=1)
    print('wrote', DST)


if __name__ == '__main__':
    main()
