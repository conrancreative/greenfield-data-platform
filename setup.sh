#!/usr/bin/env bash
# Greenfield onboarding — run once after cloning.
set -e
cd "$(dirname "$0")"
echo "── Greenfield setup ──────────────────────────────"

# 1. Node >= 18 (scripts are zero-dependency, node itself is all you need)
if ! command -v node >/dev/null; then
  echo "✗ Node.js not found. Install: https://nodejs.org or 'brew install node'"; exit 1
fi
major=$(node -p "process.versions.node.split('.')[0]")
if [ "$major" -lt 18 ]; then echo "✗ Node >= 18 required (found $(node -v))"; exit 1; fi
echo "✓ Node $(node -v)"

# 2. .env
if [ ! -f .env ]; then
  cp .env.example .env
  echo "✓ Created .env — EDIT IT with the Supabase URL + keys (ask Tom)"
else
  echo "✓ .env exists"
fi

# 3. integrity check (no DB needed)
node pipeline/verify_seed.mjs && echo "✓ Seed integrity check passed"

echo ""
echo "Next steps:"
echo "  1. Fill in .env  (SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY)"
echo "  2. Try:  node pipeline/daily_ingest.mjs --dry-run"
echo "  3. Open frontend/index.html in a browser, paste URL + anon key"
echo "  4. Read CLAUDE.md (or just open Claude Code here — it reads it automatically)"
