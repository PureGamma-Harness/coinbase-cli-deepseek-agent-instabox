#!/usr/bin/env bash
. "$(dirname "$0")/../helper.sh"
setup

# Exercise the complete script against an isolated home and a models-only stub.
sed "s|/data/home|$TESTDIR/home|g" "$ROOT/scripts/ds-model.sh" > "$TESTDIR/discover.sh"
cat > "$STUB_DIR/curl" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "${!#}" >> "$STUB_LOG"
case "${!#}" in */v1/models) ;; *) exit 1 ;; esac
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
  DEEPSEEK_API_KEY=fixture bash "$TESTDIR/discover.sh" --dry-run "$@" 2>&1
}
export OFFERED='{"data":[{"id":"deepseek-v4-flash"},{"id":"deepseek-flash"},{"id":"deepseek-v4-pro"}]}'
preview="$(discover)"
assert_contains "$preview" 'nothing written, no inference requested' '预览时跳过写入和推理'
assert_eq "$(cat "$STUB_LOG")" 'https://api.deepseek.com/v1/models' '预览只请求模型目录一次'
if [ -e "$TESTDIR/home" ]; then bad '预览写入了配置目录'; else ok '预览不创建配置目录'; fi
assert_contains "$preview" 'model = deepseek-flash' '1214 优先使用官方 Flash ID'
assert_contains "$(discover --model deepseek-v4-pro)" 'model = deepseek-v4-pro' '保留显式选择'
assert_not_contains "$(discover --list-models)" 'model = ' '只列出模型时不选择'
OFFERED='{"data":[{"id":"custom-flash"}]}'
assert_contains "$(discover --model pg-1214)" 'model = pg-1214' '目录外的显式 ID 仅提示，不替换'
assert_contains "$(discover)" 'model = custom-flash' '兼容自托管模型名'
OFFERED='{"data":[{"id":"one"},{"id":"two"}]}'
discover >/dev/null
assert_exit "$?" 2 '无法确定时要求显式选择'
finish
