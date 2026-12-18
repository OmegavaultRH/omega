// EXPERIMENTAL / LOCAL ONLY / NOT FOR REAL FUNDS.
// Classical pool ragequit (circuit revision 2, RT2-P-07): proves knowledge of the note preimage, reveals only the
// commitment, the nullifier hash, value, label and the depositor-bound context.
pragma circom 2.2.0;
include "./ragequit.circom";
component main {public [value, label, context]} = Ragequit();
