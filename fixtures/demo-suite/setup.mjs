// Stands in for the CI machine falling over. With FLAKERANK_INFRA=1 every test in the
// run fails for a reason that has nothing to do with any of them.
import { beforeEach } from 'vitest';

beforeEach(() => {
  if (process.env.FLAKERANK_INFRA === '1') {
    throw new Error('JavaScript heap out of memory');
  }
});
