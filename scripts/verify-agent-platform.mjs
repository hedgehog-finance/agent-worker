#!/usr/bin/env node

// Matrix labels are claims; check the actual runtime before accepting test results.
const target = process.env.AGENT_TEST_TARGET;
const nodeVersion = process.env.AGENT_TEST_NODE;
if (!target || !nodeVersion) throw new Error('AGENT_TEST_TARGET and AGENT_TEST_NODE are required');
if (`${process.platform}-${process.arch}` !== target) {
  throw new Error(`Expected ${target}, running ${process.platform}-${process.arch}`);
}
const actual = process.versions.node;
if (nodeVersion === '24' ? actual.split('.')[0] !== '24' : actual !== nodeVersion) {
  throw new Error(`Expected Node ${nodeVersion}, running ${actual}`);
}
console.log(`Native external-agent validation: ${target}, Node ${actual}`);
