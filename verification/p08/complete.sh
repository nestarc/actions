#!/bin/sh
# Run the frozen suite against disposable servers only.
set -eu
cd "$(dirname "$0")/../.."
unset ACTIONS_TEST_DATABASE_URL
if [ -z "${P08_OUTPUT_DIR:-}" ]; then
  P08_OUTPUT_DIR=$(mktemp -d)
fi
export P08_OUTPUT_DIR
printf 'P08 evidence in %s\n' "$P08_OUTPUT_DIR"
npm run build
node --test verification/p08/model.test.mjs verification/p08/frozen/*.test.mjs verification/p08/frozen/*/*.test.mjs
for flag in --p08 --p08-2 --p08-4 --p08-5 --p08-6 --p08-7 --p08-8 --p08-9 --p08-10 \
            --p08-11 --p08-12 --p08-13 --p08-14 --p08-15 --p08-16 --p08-17 --p08-18 \
            --p08-19 --p08-20 --p08-21 --p08-23
do
  printf '\nRunning %s\n' "$flag"
  node scripts/check-postgres.mjs "$flag"
done
node verification/p08/frozen/report.mjs "$P08_OUTPUT_DIR"
