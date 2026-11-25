import { isAbsolute } from 'node:path';
import { registerBootEvaluationTests } from '../tests/runtime/boot.test.mjs';
import { registerTests } from '../tests/runtime/settings.test.mjs';
import { registerObservationTests } from '../tests/runtime/observations.test.mjs';
import { registerEvaluationTests } from '../tests/runtime/evaluation.test.mjs';
import { registerEquivalenceTests } from '../tests/runtime/equivalence.test.mjs';

const args = process.argv.slice(2);
if (args.length !== 1 || !isAbsolute(args[0])) throw new Error('Usage: npm run test:runtime -- /absolute/path/to/unmodified/hindsight-coding-agents');
await registerTests(args[0]);
await registerObservationTests(args[0]);
await registerEvaluationTests(args[0]);
await registerEquivalenceTests(args[0]);
await registerBootEvaluationTests(args[0]);
