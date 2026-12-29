#!/usr/bin/env bash
# Guided container setup for Software Factory (Docker or Podman, local source build).
# Run inside the target project repository:
#   bash /path/to/software-factory/scripts/setup-container.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_FACTORY_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

ENGINE=""
PROVIDER=""
MODEL=""
BASE_URL=""
CREDENTIAL_ENV="OPENROUTER_API_KEY"
BROWSER_PROVIDER=""
BROWSER_MODEL=""
BROWSER_BASE_URL=""
BROWSER_CREDENTIAL_ENV=""
MCP_CONFIG=""
FACTORY_DIR="$DEFAULT_FACTORY_DIR"
YES=0
DRY_RUN=0
SKIP_BUILD=0
SKIP_ONBOARD=0
NO_LOGIN=0
NO_COMMIT=0
HOST_AUTH="auto"

usage() {
  cat <<'EOF'
Usage: bash scripts/setup-container.sh [options]

Options:
  --engine <docker|podman>       Container engine (prompted when omitted)
  --provider <provider>          opencode | claude_code | codex | openrouter (prompted when omitted)
  --model <model>                Model for the main profile
  --base-url <url>               Base URL for OpenAI-compatible/OpenRouter API
  --credential-env <name>        Environment variable name for the API key (default OPENROUTER_API_KEY)
  --browser-provider <provider>  Fallback provider for roles needing browser/web capabilities
  --browser-model <model>        Model for the browser fallback profile
  --mcp-config <host-path>       MCP config file for Claude Code browser capability
  --factory-dir <path>           Local software-factory checkout (defaults to this script's repo)
  --yes                          Non-interactive: no menus, no interactive logins; imports available host auth
  --use-host-auth                Import host gh/provider auth into the container when available (no prompt)
  --no-host-auth                 Never import host auth; keep container authentication isolated (default: prompt)
  --dry-run                      Print planned actions without writing files or running containers
  --skip-build                   Reuse the existing image without rebuilding
  --skip-onboard                 Build/start the container and wrapper only (skip factory onboard)
  --no-login                     Skip auth setup (unless --use-host-auth is passed explicitly)
  --no-commit                    Pass --no-commit to factory onboard
  -h, --help                     Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --engine) ENGINE="${2:-}"; shift 2 ;;
    --provider) PROVIDER="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --credential-env) CREDENTIAL_ENV="${2:-}"; shift 2 ;;
    --browser-provider) BROWSER_PROVIDER="${2:-}"; shift 2 ;;
    --browser-model) BROWSER_MODEL="${2:-}"; shift 2 ;;
    --browser-base-url) BROWSER_BASE_URL="${2:-}"; shift 2 ;;
    --browser-credential-env) BROWSER_CREDENTIAL_ENV="${2:-}"; shift 2 ;;
    --mcp-config) MCP_CONFIG="${2:-}"; shift 2 ;;
    --factory-dir) FACTORY_DIR="${2:-}"; shift 2 ;;
    --yes) YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-onboard) SKIP_ONBOARD=1; shift ;;
    --no-login) NO_LOGIN=1; shift ;;
    --use-host-auth) HOST_AUTH="import"; shift ;;
    --no-host-auth) HOST_AUTH="off"; shift ;;
    --no-commit) NO_COMMIT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
info() { printf '[factory-setup] %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

has_tty() { [ -e /dev/tty ] && ( : < /dev/tty ) 2>/dev/null; }

ask_text() {
  local question="$1" default_value="${2:-}" answer
  if [ "$YES" -eq 1 ]; then
    printf '%s' "$default_value"
    return 0
  fi
  if has_tty; then
    printf '%s' "$question" >&2
    if [ -n "$default_value" ]; then printf ' [%s]' "$default_value" >&2; fi
    printf ': ' >&2
    read -r answer < /dev/tty
  else
    read -r -p "$question: " answer
  fi
  printf '%s' "${answer:-$default_value}"
}

ask_confirm() {
  local question="$1" default_value="${2:-Y}" answer hint="Y/n"
  [ "$default_value" = "N" ] && hint="y/N"
  if [ "$YES" -eq 1 ]; then
    [ "$default_value" = "Y" ]
    return $?
  fi
  if has_tty; then
    printf '%s [%s]: ' "$question" "$hint" >&2
    read -r answer < /dev/tty
  else
    read -r -p "$question [$hint]: " answer
  fi
  answer="${answer:-$default_value}"
  case "${answer,,}" in y|yes|s|si) return 0 ;; *) return 1 ;; esac
}

choose_option() {
  local question="$1" default_choice="$2"
  shift 2
  local options=("$@") i answer
  if [ "$YES" -eq 1 ]; then
    printf '%s' "$default_choice"
    return 0
  fi
  printf '%s\n' "$question" >&2
  for i in "${!options[@]}"; do
    printf '  %d) %s\n' "$((i + 1))" "${options[$i]}" >&2
  done
  while true; do
    if has_tty; then
      printf 'Choice [%s]: ' "$default_choice" >&2
      read -r answer < /dev/tty
    else
      read -r -p "Choice [$default_choice]: " answer
    fi
    answer="${answer:-$default_choice}"
    if [[ "$answer" =~ ^[0-9]+$ ]] && [ "$answer" -ge 1 ] && [ "$answer" -le "${#options[@]}" ]; then
      printf '%s' "${options[$((answer - 1))]}"
      return 0
    fi
    for i in "${options[@]}"; do
      # Allow matching either the display label or a simple lowercase keyword.
      local key="${i%% *}"
      if [ "$answer" = "$key" ]; then
        printf '%s' "$i"
        return 0
      fi
    done
    info "Invalid choice: $answer"
  done
}

# 1. Target project repository checks (read-only).
PROJECT_DIR="$(git rev-parse --show-toplevel 2>/dev/null)" || die "Run this command inside the target project's Git repository."
FACTORY_DIR="$(cd "$FACTORY_DIR" 2>/dev/null && pwd)" || die "Factory directory not found: $FACTORY_DIR"
TEMPLATE_FILE="$FACTORY_DIR/container/Containerfile"
[ -f "$TEMPLATE_FILE" ] || die "Missing container template: $TEMPLATE_FILE"
STATE_DIR="$PROJECT_DIR/software-factory"

# 2. Choices.
if [ -z "$ENGINE" ]; then
  ENGINE="$(choose_option "Choose the container engine:" 1 "docker" "podman")"
fi
case "$ENGINE" in docker|podman) ;; *) die "Invalid engine '$ENGINE' (expected docker or podman)" ;; esac

if [ -z "$PROVIDER" ]; then
  PROVIDER_LABEL="$(choose_option "Choose the agent provider:" 1 \
    "OpenCode" "Claude Code" "Codex" "OpenAI-compatible API (OpenRouter/custom base_url)")"
  case "$PROVIDER_LABEL" in
    OpenCode*) PROVIDER="opencode" ;;
    Claude*) PROVIDER="claude_code" ;;
    Codex*) PROVIDER="codex" ;;
    OpenAI*) PROVIDER="openrouter" ;;
  esac
fi
case "$PROVIDER" in opencode|claude_code|codex|openrouter) ;; *) die "Invalid provider '$PROVIDER'" ;; esac

if [ -z "$MODEL" ] && [ "$PROVIDER" = "openrouter" ] && [ "$YES" -eq 0 ]; then
  MODEL="$(ask_text "Model name (OpenRouter or provider/model)" "")"
fi
if [ "$PROVIDER" = "openrouter" ] && [ -z "$BASE_URL" ]; then
  BASE_URL="$(ask_text "OpenAI-compatible base URL" "https://openrouter.ai/api/v1")"
fi

if [ -z "$BROWSER_PROVIDER" ] && [ "$PROVIDER" != "opencode" ] && [ -z "$MCP_CONFIG" ]; then
  if [ "$YES" -eq 0 ]; then
    if ask_confirm "Use OpenCode for roles requiring a browser (docs_user), authenticating it separately?" "Y"; then
      BROWSER_PROVIDER="opencode"
      if [ -z "$BROWSER_MODEL" ]; then
        BROWSER_MODEL="$(ask_text "Browser-capable model" "deepseek-v4.1-flash")"
      fi
    fi
  else
    info "Non-interactive mode: no browser fallback chosen. Onboard will fail early if the chosen provider lacks required capabilities."
  fi
fi

SLUG="$(basename "$PROJECT_DIR" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-*//; s/-*$//')"
[ -n "$SLUG" ] || SLUG="project"
HASH="$(printf '%s' "$PROJECT_DIR" | sha256sum | cut -c1-8)"
CONTAINER_NAME="sf-${SLUG}-${HASH}"
IMAGE_NAME="software-factory-local:${SLUG}-${HASH}"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"

INSTALL_OPENCODE=false
INSTALL_CLAUDE=false
INSTALL_CODEX=false
if [ "$PROVIDER" = "opencode" ] || [ "$BROWSER_PROVIDER" = "opencode" ]; then INSTALL_OPENCODE=true; fi
if [ "$PROVIDER" = "claude_code" ] || [ "$BROWSER_PROVIDER" = "claude_code" ]; then INSTALL_CLAUDE=true; fi
if [ "$PROVIDER" = "codex" ] || [ "$BROWSER_PROVIDER" = "codex" ]; then INSTALL_CODEX=true; fi
# Never store literal secrets in build args: only CLI installation toggles and versions.

say "Software Factory container plan:"
say "  Engine:           $ENGINE"
say "  Project:          $PROJECT_DIR"
say "  Local state dir:  $STATE_DIR (gitignored)"
say "  Main provider:    $PROVIDER${MODEL:+ ($MODEL)}"
if [ -n "$BROWSER_PROVIDER" ]; then say "  Browser profile:  $BROWSER_PROVIDER${BROWSER_MODEL:+ ($BROWSER_MODEL)}"; fi
say "  Container:        $CONTAINER_NAME"
say "  Image:            $IMAGE_NAME (local build from $FACTORY_DIR)"
say "  Host auth:        $HOST_AUTH (auto | import | off)"

if [ "$DRY_RUN" -eq 1 ]; then
  if ! command -v "$ENGINE" >/dev/null 2>&1; then
    say "  Note: '$ENGINE' is not installed on this machine (dry run only)."
  fi
  say "Dry run complete: no files written, no container built or started."
  exit 0
fi

if ! command -v "$ENGINE" >/dev/null 2>&1; then
  die "'$ENGINE' is not installed. Install $ENGINE first (or choose the other engine)."
fi
if ! "$ENGINE" info >/dev/null 2>&1; then
  die "Cannot talk to $ENGINE daemon/socket. Check that $ENGINE is running and your user can access it."
fi

# 3. Gitignore entries are written only after factory onboard runs (or before exit
# when --skip-onboard is used), so setup never dirties .gitignore before onboarding
# switches to production and pulls master.
ensure_gitignore_entry() {
  local entry="$1" file="$PROJECT_DIR/.gitignore"
  [ -f "$file" ] || : > "$file"
  if ! awk -v target="$entry" 'index($0, target) == 1 && length($0) == length(target) { found=1 } END { exit !found }' "$file"; then
    printf '%s\n' "$entry" >> "$file"
  fi
}

ensure_project_gitignore() {
  for entry in "/software-factory/" ".factory/local.json" ".factory/backups/" ".factory/worktrees/" ".factory/ui/"; do
    ensure_gitignore_entry "$entry"
  done
  git -C "$PROJECT_DIR" check-ignore -q -- "software-factory/probe" || die "Failed to ignore software-factory/"
  git -C "$PROJECT_DIR" check-ignore -q -- ".factory/worktrees/probe" || die "Failed to ignore .factory/worktrees/"
}

# 4. Persistent local state directory, Containerfile copy, template .env and wrapper.
mkdir -p "$STATE_DIR/home" "$STATE_DIR/state" "$STATE_DIR/bin"
chmod 700 "$STATE_DIR"
chmod 700 "$STATE_DIR/home"
chmod 700 "$STATE_DIR/state"
cp "$TEMPLATE_FILE" "$STATE_DIR/Containerfile"

copy_mcp_into_home() {
  if [ -n "$MCP_CONFIG" ]; then
    [ -f "$MCP_CONFIG" ] || die "MCP config file not found: $MCP_CONFIG"
    cp "$MCP_CONFIG" "$STATE_DIR/home/mcp.json"
    chmod 600 "$STATE_DIR/home/mcp.json"
    MCP_CONFIG="/state/home/mcp.json"
  fi
}
copy_mcp_into_home

if [ ! -f "$STATE_DIR/.env" ]; then
  {
    printf '# Runtime environment for API keys. Never commit this file.\n'
    if [ "$PROVIDER" = "openrouter" ] || [ "$BROWSER_PROVIDER" = "openrouter" ]; then
      printf '%s=\n' "$CREDENTIAL_ENV"
    fi
  } > "$STATE_DIR/.env"
fi
chmod 600 "$STATE_DIR/.env"

read_env_value() {
  local key="$1" line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key="*) printf '%s' "${line#*=}"; return 0 ;;
    esac
  done < "$STATE_DIR/.env"
  return 1
}

write_env_value() {
  local key="$1" value="$2" tmp="$STATE_DIR/.env.tmp.$$" line
  case "$value" in
    *$'\n'*|*$'\r'*) die "API key must be a single line" ;;
  esac
  : > "$tmp"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$key="*) ;; *) printf '%s\n' "$line" >> "$tmp" ;; esac
  done < "$STATE_DIR/.env"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$STATE_DIR/.env"
  chmod 600 "$STATE_DIR/.env"
}

if [ "$PROVIDER" = "openrouter" ] || [ "$BROWSER_PROVIDER" = "openrouter" ]; then
  if [ "$NO_LOGIN" -eq 0 ]; then
    CURRENT_KEY="$(read_env_value "$CREDENTIAL_ENV" || true)"
    if [ -z "$CURRENT_KEY" ]; then
      if [ "$YES" -eq 1 ]; then
        die "Missing API key. Put ${CREDENTIAL_ENV}=... into $STATE_DIR/.env (chmod 600) and rerun."
      fi
      printf 'Paste API key for %s (hidden input, stored only in %s/.env): ' "$PROVIDER" "$STATE_DIR" >&2
      IFS= read -r -s API_KEY_INPUT < /dev/tty || IFS= read -r -s API_KEY_INPUT
      printf '\n' >&2
      [ -n "$API_KEY_INPUT" ] || die "Empty API key"
      write_env_value "$CREDENTIAL_ENV" "$API_KEY_INPUT"
      unset API_KEY_INPUT
    fi
  fi
fi

# Wrapper script executed on the host to run factory commands inside the container.
{
  printf 'ENGINE=%q\n' "$ENGINE"
  printf 'CONTAINER_NAME=%q\n' "$CONTAINER_NAME"
  printf 'PROJECT_DIR=%q\n' "$PROJECT_DIR"
} > "$STATE_DIR/runtime.env"
chmod 600 "$STATE_DIR/runtime.env"

cat > "$STATE_DIR/bin/factory" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=/dev/null
source "$STATE_DIR/runtime.env"

if ! "$ENGINE" container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  echo "Container $CONTAINER_NAME not found. Rerun scripts/setup-container.sh." >&2
  exit 1
fi
if [ "$("$ENGINE" inspect -f '{{.State.Running}}' "$CONTAINER_NAME")" != "true" ]; then
  "$ENGINE" start "$CONTAINER_NAME" >/dev/null
fi

exec_flags=(-i)
if [ -t 0 ] && [ -t 1 ]; then
  exec_flags+=(-t)
fi

workdir="$PROJECT_DIR"
case "$PWD" in
  "$PROJECT_DIR"|"$PROJECT_DIR"/*) workdir="$PWD" ;;
esac

exec "$ENGINE" exec "${exec_flags[@]}" -w "$workdir" "$CONTAINER_NAME" \
  node /opt/software-factory/dist/cli/main.js "$@"
EOF
chmod 0755 "$STATE_DIR/bin/factory"

# 5. Build image from the local source checkout (no secrets in build args).
BUILD_ARGS=(
  --build-arg "HOST_UID=$HOST_UID"
  --build-arg "HOST_GID=$HOST_GID"
  --build-arg "INSTALL_OPENCODE=$INSTALL_OPENCODE"
  --build-arg "INSTALL_CLAUDE_CODE=$INSTALL_CLAUDE"
  --build-arg "INSTALL_CODEX=$INSTALL_CODEX"
  --build-arg "PNPM_VERSION=${PNPM_VERSION:-12.30.1}"
  --build-arg "GH_VERSION=${GH_VERSION:-2.108.0}"
  --build-arg "OPENCODE_VERSION=${OPENCODE_VERSION:-2.6.7}"
  --build-arg "CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION:-2.1.357}"
  --build-arg "CODEX_VERSION=${CODEX_VERSION:-0.180.0}"
)

if [ "$SKIP_BUILD" -eq 0 ]; then
  info "Building image $IMAGE_NAME with $ENGINE (first build can take a few minutes)..."
  "$ENGINE" build "${BUILD_ARGS[@]}" -t "$IMAGE_NAME" -f "$STATE_DIR/Containerfile" "$FACTORY_DIR"
fi

# 6. Persistent container lifecycle (keeps preview processes alive between CLI invocations).
remove_managed_container() {
  if "$ENGINE" container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    local owner_label
    owner_label="$("$ENGINE" inspect -f '{{ index .Config.Labels "software-factory.project-dir" }}' "$CONTAINER_NAME" 2>/dev/null || true)"
    if [ "$owner_label" != "$PROJECT_DIR" ]; then
      die "Refusing to replace container $CONTAINER_NAME: it is not managed for $PROJECT_DIR"
    fi
    "$ENGINE" rm -f "$CONTAINER_NAME" >/dev/null
  fi
}

start_container() {
  remove_managed_container
  local run_args=(
    run -d
    --name "$CONTAINER_NAME"
    --hostname software-factory
    --label software-factory.managed=true
    --label "software-factory.project-dir=$PROJECT_DIR"
    -e HOME=/state/home
    -e XDG_CONFIG_HOME=/state/home/.config
    -e XDG_DATA_HOME=/state/home/.local/share
    -e GH_CONFIG_DIR=/state/home/.config/gh
    -e FACTORY_HOME=/state/factory-home
    -e CHROME_BIN=/usr/bin/chromium
    -e CHROMIUM_BIN=/usr/bin/chromium
    -e BROWSER=/usr/bin/chromium
    -w "$PROJECT_DIR"
    -v "$PROJECT_DIR:$PROJECT_DIR"
    -v "$STATE_DIR/home:/state/home"
    -v "$STATE_DIR/state:/state/factory-home"
    --env-file "$STATE_DIR/.env"
  )
  if [ "$ENGINE" = "podman" ]; then
    run_args+=(--userns=keep-id)
  fi
  if [ -n "${SSH_AUTH_SOCK:-}" ] && [ -S "${SSH_AUTH_SOCK:-}" ]; then
    run_args+=(-v "$SSH_AUTH_SOCK:/run/ssh-agent.sock" -e SSH_AUTH_SOCK=/run/ssh-agent.sock)
  fi
  run_args+=("$IMAGE_NAME")
  "$ENGINE" "${run_args[@]}" >/dev/null
}

start_container
info "Container $CONTAINER_NAME is running."

# 7. Git identity and credential helper inside the persistent container HOME.
USER_NAME="$(git config user.name || true)"
USER_EMAIL="$(git config user.email || true)"
if [ -n "$USER_NAME" ]; then "$ENGINE" exec "$CONTAINER_NAME" git config --global user.name "$USER_NAME"; fi
if [ -n "$USER_EMAIL" ]; then "$ENGINE" exec "$CONTAINER_NAME" git config --global user.email "$USER_EMAIL"; fi
"$ENGINE" exec "$CONTAINER_NAME" git config --global credential.https://github.com.helper '!gh auth git-credential'
"$ENGINE" exec "$CONTAINER_NAME" git config --global --add safe.directory "$PROJECT_DIR"

ct_exec_tty() {
  if [ -t 0 ] && [ -t 1 ]; then
    "$ENGINE" exec -it -w "$PROJECT_DIR" "$CONTAINER_NAME" "$@"
  else
    "$ENGINE" exec -i -w "$PROJECT_DIR" "$CONTAINER_NAME" "$@"
  fi
}

container_gh_authenticated() {
  "$ENGINE" exec "$CONTAINER_NAME" gh auth status >/dev/null 2>&1
}

container_gh_has_project_scope() {
  "$ENGINE" exec "$CONTAINER_NAME" gh auth status 2>&1 | grep -q "'project'"
}

container_opencode_authenticated() {
  "$ENGINE" exec "$CONTAINER_NAME" opencode auth list 2>/dev/null | grep -q "stored"
}

container_codex_authenticated() {
  "$ENGINE" exec "$CONTAINER_NAME" test -s /state/home/.codex/auth.json >/dev/null 2>&1
}

confirm_import_host_auth() {
  local label="$1"
  case "$HOST_AUTH" in off) return 1 ;; import) return 0 ;; esac
  if [ "$YES" -eq 1 ]; then return 0; fi
  ask_confirm "Import host $label authentication into the project container?" "Y"
}

import_host_github_auth() {
  if [ "$HOST_AUTH" != "import" ] && container_gh_authenticated && container_gh_has_project_scope; then
    info "GitHub CLI is already authenticated inside the container."
    return 0
  fi
  if ! command -v gh >/dev/null 2>&1; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host gh is not installed; cannot import host GitHub authentication."; fi
    return 1
  fi
  local host_status
  host_status="$(gh auth status 2>&1 || true)"
  if ! printf '%s' "$host_status" | grep -q "Logged in"; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host GitHub CLI is not authenticated; cannot import host GitHub authentication."; fi
    return 1
  fi
  if ! printf '%s' "$host_status" | grep -q "'project'"; then
    if [ "$YES" -eq 0 ]; then
      if ask_confirm "Host GitHub CLI lacks the 'project' scope. Run 'gh auth refresh -s project' on the host now?" "Y"; then
        gh auth refresh --hostname github.com -s project || true
        host_status="$(gh auth status 2>&1 || true)"
      fi
    fi
  fi
  if ! printf '%s' "$host_status" | grep -q "'project'"; then
    info "Host GitHub authentication lacks the 'project' scope; using container login instead."
    return 1
  fi
  if ! confirm_import_host_auth "GitHub"; then return 1; fi
  local token imported=0
  token="$(gh auth token 2>/dev/null || true)"
  if [ -z "$token" ]; then
    info "Could not read the host GitHub token; using container login instead."
    return 1
  fi
  if printf '%s\n' "$token" | "$ENGINE" exec -i "$CONTAINER_NAME" gh auth login --with-token --hostname github.com >/dev/null 2>&1; then
    if container_gh_authenticated && container_gh_has_project_scope; then
      imported=1
    fi
  fi
  unset token
  if [ "$imported" -eq 1 ]; then
    info "Imported host GitHub CLI authentication into the container."
    return 0
  fi
  info "Host GitHub authentication import failed; using container login instead."
  return 1
}

import_host_opencode_auth() {
  if [ "$HOST_AUTH" != "import" ] && container_opencode_authenticated; then
    info "OpenCode is already authenticated inside the container."
    return 0
  fi
  if ! command -v opencode >/dev/null 2>&1; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host opencode is not installed; cannot import host OpenCode authentication."; fi
    return 1
  fi
  if ! opencode auth list 2>/dev/null | grep -q "stored"; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host OpenCode has no stored credentials; using container login instead."; fi
    return 1
  fi
  if ! confirm_import_host_auth "OpenCode"; then return 1; fi
  if opencode auth export 2>/dev/null | "$ENGINE" exec -i "$CONTAINER_NAME" opencode auth import >/dev/null 2>&1 && container_opencode_authenticated; then
    info "Imported host OpenCode authentication into the container."
    return 0
  fi
  info "Host OpenCode authentication import failed; using container login instead."
  return 1
}

import_host_codex_auth() {
  if [ "$HOST_AUTH" != "import" ] && container_codex_authenticated; then
    info "Codex is already authenticated inside the container."
    return 0
  fi
  local auth_file="$HOME/.codex/auth.json"
  if [ ! -s "$auth_file" ]; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host Codex authentication file not found; using container login instead."; fi
    return 1
  fi
  if ! confirm_import_host_auth "Codex"; then return 1; fi
  mkdir -p "$STATE_DIR/home/.codex"
  chmod 700 "$STATE_DIR/home/.codex"
  cp "$auth_file" "$STATE_DIR/home/.codex/auth.json"
  chmod 600 "$STATE_DIR/home/.codex/auth.json"
  if [ -f "$HOME/.codex/config.toml" ]; then
    cp "$HOME/.codex/config.toml" "$STATE_DIR/home/.codex/config.toml"
    chmod 600 "$STATE_DIR/home/.codex/config.toml"
  fi
  info "Imported host Codex authentication into the container."
  return 0
}

host_claude_has_auth() {
  if [ -s "$HOME/.claude/.credentials.json" ]; then return 0; fi
  if command -v claude >/dev/null 2>&1; then
    claude auth status 2>/dev/null | grep -Eq '"loggedIn"[[:space:]]*:[[:space:]]*true' && return 0
  fi
  return 1
}

import_host_claude_auth() {
  if [ "$HOST_AUTH" != "import" ] && "$ENGINE" exec "$CONTAINER_NAME" claude auth status >/dev/null 2>&1; then
    info "Claude Code is already authenticated inside the container."
    return 0
  fi
  if ! host_claude_has_auth; then
    if [ "$HOST_AUTH" = "import" ]; then info "Host Claude Code has no importable authentication; using container login instead."; fi
    return 1
  fi
  if ! confirm_import_host_auth "Claude Code"; then return 1; fi
  mkdir -p "$STATE_DIR/home/.claude"
  chmod 700 "$STATE_DIR/home/.claude"
  local copied=0
  for relative in ".claude.json" ".claude/.credentials.json" ".claude/settings.json" ".claude/auth.json"; do
    if [ -s "$HOME/$relative" ]; then
      mkdir -p "$(dirname "$STATE_DIR/home/$relative")"
      cp "$HOME/$relative" "$STATE_DIR/home/$relative"
      chmod 600 "$STATE_DIR/home/$relative"
      copied=1
    fi
  done
  if [ "$copied" -eq 1 ]; then
    info "Imported host Claude Code authentication into the container."
    return 0
  fi
  info "Host Claude Code authentication import failed; using container login instead."
  return 1
}

import_host_provider_auth() {
  case "$1" in
    opencode) import_host_opencode_auth ;;
    claude_code) import_host_claude_auth ;;
    codex) import_host_codex_auth ;;
    openrouter) return 0 ;;
    *) return 1 ;;
  esac
}

# 8. Optional host authentication import, then guided interactive logins.
if [ "$HOST_AUTH" != "off" ] && { [ "$NO_LOGIN" -eq 0 ] || [ "$HOST_AUTH" = "import" ]; }; then
  info "Checking host authentication for import..."
  import_host_github_auth || true
  import_host_provider_auth "$PROVIDER" || true
  if [ -n "$BROWSER_PROVIDER" ] && [ "$BROWSER_PROVIDER" != "$PROVIDER" ]; then
    import_host_provider_auth "$BROWSER_PROVIDER" || true
  fi
fi

if [ "$NO_LOGIN" -eq 0 ] && [ "$YES" -eq 0 ] && [ "$SKIP_ONBOARD" -eq 0 ]; then
  info "GitHub CLI authentication..."
  if ! container_gh_authenticated; then
    ct_exec_tty gh auth login --hostname github.com --git-protocol https
  fi
  GH_STATUS="$("$ENGINE" exec "$CONTAINER_NAME" gh auth status 2>&1 || true)"
  if ! printf '%s' "$GH_STATUS" | grep -q "'project'"; then
    info "Refreshing GitHub token with the 'project' scope for GitHub Projects..."
    ct_exec_tty gh auth refresh --hostname github.com -s project
  fi

  if [ "$INSTALL_OPENCODE" = "true" ] && [ "$PROVIDER" = "opencode" ]; then
    if ! container_opencode_authenticated; then
      info "OpenCode authentication..."
      if ask_confirm "Run 'opencode auth login' inside the container now?" "Y"; then
        ct_exec_tty opencode auth login
      fi
    fi
  fi
  if [ "$PROVIDER" = "claude_code" ]; then
    info "Claude Code authentication..."
    if ! "$ENGINE" exec "$CONTAINER_NAME" claude auth status >/dev/null 2>&1; then
      ct_exec_tty claude auth login
    fi
  fi
  if [ "$PROVIDER" = "codex" ]; then
    info "Codex authentication..."
    if ! container_codex_authenticated; then
      ct_exec_tty codex login
    fi
  fi
  if [ "$BROWSER_PROVIDER" = "opencode" ]; then
    if ! container_opencode_authenticated; then
      info "OpenCode (browser roles) authentication..."
      if ask_confirm "Run 'opencode auth login' for the browser profile?" "Y"; then
        ct_exec_tty opencode auth login
      fi
    fi
  fi
fi

if [ "$SKIP_ONBOARD" -eq 1 ]; then
  ensure_project_gitignore
  say "Setup complete (factory onboard skipped)."
  say "Run factory commands with: $STATE_DIR/bin/factory <command>"
  exit 0
fi

ONBOARD_ARGS=(
  --provider "$PROVIDER"
  --credential-env "$CREDENTIAL_ENV"
)
[ -n "$MODEL" ] && ONBOARD_ARGS+=(--model "$MODEL")
[ -n "$BASE_URL" ] && ONBOARD_ARGS+=(--base-url "$BASE_URL")
[ -n "$MCP_CONFIG" ] && ONBOARD_ARGS+=(--mcp-config "$MCP_CONFIG")
[ -n "$BROWSER_PROVIDER" ] && ONBOARD_ARGS+=(--browser-provider "$BROWSER_PROVIDER")
[ -n "$BROWSER_MODEL" ] && ONBOARD_ARGS+=(--browser-model "$BROWSER_MODEL")
[ -n "$BROWSER_BASE_URL" ] && ONBOARD_ARGS+=(--browser-base-url "$BROWSER_BASE_URL")
[ -n "$BROWSER_CREDENTIAL_ENV" ] && ONBOARD_ARGS+=(--browser-credential-env "$BROWSER_CREDENTIAL_ENV")
[ "$YES" -eq 1 ] && ONBOARD_ARGS+=(--yes)
[ "$NO_COMMIT" -eq 1 ] && ONBOARD_ARGS+=(--no-commit)

info "Running guided project onboarding inside the container..."
"$STATE_DIR/bin/factory" onboard "${ONBOARD_ARGS[@]}"
ensure_project_gitignore

say ""
say "Setup complete."
say "Factory CLI wrapper: $STATE_DIR/bin/factory"
say "Next steps:"
say "  cd $PROJECT_DIR"
say "  ./software-factory/bin/factory agent install --agent claude_code   # or codex / opencode"
say "  Open the project in your coding agent and ask it to list the factory tasks,"
say "  create a task, or take an issue from Ready to start it."
say "  CLI alternative: ./software-factory/bin/factory work --issue <issue-number> --authorize"
