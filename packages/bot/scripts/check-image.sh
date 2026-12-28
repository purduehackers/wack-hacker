#!/usr/bin/env bash
# Run the production image with no Internet route or production credentials.
set -euo pipefail
image=${1:?Pass the bot image}
redis_image=${2:?Pass the Redis image}
network="wack-image-check-$$"
docker network create --internal "$network" >/dev/null

cleanup_gateway_check() {
  if [ -n "${peer:-}" ]; then docker rm -f "$peer" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
trap cleanup_gateway_check EXIT

peer=$(docker run -d --rm --network "$network" --network-alias redis "$redis_image" redis-server --save "" --appendonly no)
docker run --rm --platform linux/amd64 --network "$network" "$image" bun scripts/check-container.ts
