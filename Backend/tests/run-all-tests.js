'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

console.log('Running SpeakMate Full Test Suites...\n');

const suites = [
  'ai-provider-test.js',
  'acceptance-test.js',
  'unlimited-conversation-test.js',
  'auth-access-test.js',
  'integration-test.js'
];

for (const suite of suites) {
  console.log(`\n=================================================================`);
  console.log(`>>> Executing Suite: ${suite} <<<`);
  console.log(`=================================================================`);
  const r = spawnSync(process.execPath, [path.join(__dirname, suite)], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`\n❌ Suite ${suite} failed with exit code ${r.status}`);
    process.exit(r.status || 1);
  }
}

console.log('\n=================================================================');
console.log(`🎉 ALL ${suites.length} COMPREHENSIVE TEST SUITES PASSED WITH 100% SUCCESS!`);
console.log('=================================================================');
