#!/usr/bin/env bash
# Walks through the API against `docker compose up`. Uses the seed ids from src/db/seed.ts.
set -euo pipefail
API=${API:-http://localhost:3100}
DAY=${DAY:-2027-01-11}   # must be in the future
ID=00000000-0000-4000-8000-0000000000
DEALERSHIP=${ID}01 CUSTOMER=${ID}11 CAR1=${ID}21 CAR2=${ID}22 OIL=${ID}41 BATTERY=${ID}42

book() { # vehicle serviceType [curl args...]
  local vehicle=$1 service=$2; shift 2
  curl -sS -i -X POST "$API/appointments" -H 'content-type: application/json' "$@" -d "{
    \"dealershipId\": \"$DEALERSHIP\", \"customerId\": \"$CUSTOMER\", \"vehicleId\": \"$vehicle\",
    \"serviceTypeId\": \"$service\", \"startTime\": \"${DAY}T09:00:00+01:00\"}"
}
step() { printf '\n\n=== %s\n' "$*"; }
KEY="demo-$(date +%s)-$$"

step "Open slots for an oil change"
curl -sS "$API/availability?dealershipId=$DEALERSHIP&serviceTypeId=$OIL&date=$DAY" | head -c 300

step "Book a battery check (201)"
response=$(book $CAR1 $BATTERY -H "idempotency-key: $KEY")
echo "$response"
location=$(echo "$response" | tr -d '\r' | awk 'tolower($1) == "location:" { print $2 }')

step "Retry with the same Idempotency-Key (200, same appointment)"
book $CAR1 $BATTERY -H "idempotency-key: $KEY"

step "Second battery check at the same time: only one technician is qualified (409)"
book $CAR2 $BATTERY

step "Read it"
curl -sS "$API$location"

step "Cancel it (204)"
curl -sS -i -X DELETE "$API$location"
echo
