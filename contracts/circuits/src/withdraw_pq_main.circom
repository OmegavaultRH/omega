// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
// Variant whose notes commit a one-time post-quantum (ML-DSA) authorization key hash.
pragma circom 2.2.0;
include "./withdraw.circom";
component main {public [withdrawnValue, stateRoot, aspRoot, context, authKeyHash]} = Withdraw(20, 1);
