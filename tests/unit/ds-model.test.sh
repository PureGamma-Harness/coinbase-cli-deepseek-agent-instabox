#!/usr/bin/env bash
. "$(dirname "$0")/../helper.sh"
setup

# Stop before the first config write. Only the discovery endpoint is mocked.
sed '/^export DS_KEY=/,$d' "$ROOT/scripts/ds-model.sh" > "$TESTDIR/discover.sh"
cat > "$STUB_DIR/curl" <<'MOCK'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    printf '%s\n' "$OFFERED" > "$2"
    printf '200'
    exit 0
  fi
  shift
done
exit 1
MOCK
chmod +x "$STUB_DIR/curl"

discover() {
  DEEPSEEK_API_KEY=fixture bash "$TESTDIR/discover.sh" "$@" 2>&1
}
export OFFERED='{"data":[{"id":"deepseek-v4-flash"},{"id":"deepseek-flash"},{"id":"deepseek-v4-pro"}]}'
assert_contains "$(discover)" 'model = deepseek-flash' '1214 优先使用官方 Flash ID'
assert_contains "$(discover --model deepseek-v4-pro)" 'model = deepseek-v4-pro' '保留显式选择'
assert_not_contains "$(discover --list-models)" 'model = ' '只列出模型时不选择'
OFFERED='{"data":[{"id":"custom-flash"}]}'
assert_contains "$(discover)" 'model = custom-flash' '兼容自托管模型名'
OFFERED='{"data":[{"id":"one"},{"id":"two"}]}'
discover >/dev/null
assert_exit "$?" 2 '无法确定时要求显式选择'
finish
