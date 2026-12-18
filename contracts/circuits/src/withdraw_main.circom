// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
pragma circom 2.2.0;
include "./withdraw.circom";
component main {public [withdrawnValue, stateRoot, aspRoot, context]} = Withdraw(20, 0);
