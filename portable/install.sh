#!/usr/bin/env bash
# verme-gate installer v4 — единый способ установки: dsh plugin add.
#
#   ./install.sh                            # поставить/обновить в приватный каталог по умолчанию
#   ./install.sh --root="/opt/verme gate"   # любой каталог (в т.ч. с пробелами)
#   ./install.sh --home=existing            # поставить в существующий дом DSH пользователя
#   ./install.sh --offline                  # только из локального cache/ (без сети)
#   ./install.sh --check                    # только проверить инварианты, ничего не меняя
#   ./install.sh --repair                   # переставить инструменты и плагин поверх
#   ./install.sh --uninstall [--purge]      # снять плагин (--purge — снести каталог целиком)
#
# Что делает: ставит в ROOT приватные node/pnpm/dsh (точные версии из manifest.json, с проверкой
# sha256), ставит плагин штатной командой dsh plugin add <архив> в дом DSH внутри ROOT, проверяет
# активацию живым запуском и кладёт лаунчер. Системные node/npm/pnpm и чужой ~/.dsh не трогаются.
# Повторный запуск проверяет опубликованный релиз и обновляет плагин без дополнительных флагов.
if [ -f "$0" ] && grep -q "$(printf '\r')" "$0" 2>/dev/null; then
    printf '%s\n' "ошибка: файл сохранён с CRLF; исправьте: tr -d '\r' < install.sh > install.sh.new && mv install.sh.new install.sh" >&2
    exit 2
fi

# нужен bash: под sh (dash) скрипт не работает. При запуске файлом перезапускаемся под bash.
if [ -z "${BASH_VERSION:-}" ]; then
    if [ -f "$0" ] && command -v bash >/dev/null 2>&1; then exec bash "$0" "$@"; fi
    printf "нужен bash: запустите 'bash install.sh'\n" >&2
    exit 2
fi

set -eu

BASE="${VERME_GATE_BASE:-https://ai-labs.verme.ru/dsh-verme-gate/dsh}"
PROFILE_NAME="${VERME_GATE_PROFILE:-web}"
ROOT="${VERME_GATE_ROOT:-}"
HOME_MODE="isolated"
DRY_RUN=0
OFFLINE=0
REPAIR=0
UPDATE=0
UNINSTALL=0
PURGE=0
YES=0
CHECK=0

for arg in "$@"; do
    case "$arg" in
        --root=*) ROOT="$(printf %s "$arg" | cut -d= -f2-)" ;;
        --home=*) HOME_MODE="$(printf %s "$arg" | cut -d= -f2-)" ;;
        --profile=*) PROFILE_NAME="$(printf %s "$arg" | cut -d= -f2-)" ;;
        --base=*) BASE="$(printf %s "$arg" | cut -d= -f2-)" ;;
        --dry-run) DRY_RUN=1 ;;
        --offline) OFFLINE=1 ;;
        --repair) REPAIR=1 ;;
        --update) UPDATE=1 ;;
        --uninstall) UNINSTALL=1 ;;
        --purge) PURGE=1 ;;
        --yes|-y) YES=1 ;;
        --check) CHECK=1 ;;
        -h|--help) sed -n "1,20p" "$0" 2>/dev/null; exit 0 ;;
        *) printf "неизвестный аргумент: %s\n" "$arg" >&2; exit 2 ;;
    esac
done

say() { printf "%s\n" "$*"; }
step() { printf "\n== %s\n" "$*"; }
note() { printf "   %s\n" "$*"; }
warn() { printf "!  %s\n" "$*" >&2; }
die() { printf "ошибка: %s\n" "$*" >&2; exit 1; }
if [ "$PURGE" = 1 ]; then
    [ "$UNINSTALL" = 1 ] && [ "$YES" = 1 ] || die "--purge требует --uninstall --yes до начала удаления"
fi

# Артефакты старой установки «оверлеем». Установка через патч профиля исключена (решение
# владельца, 2026-11-01): cordis.patch.yml правит только сам DSH. Оверлей — это insert-блок с
# id: verme-gate (или name: …/plugins/verme-gate/index.js) либо каталог $DSH_HOME/plugins/verme-gate.
# Запись «- id: verme-gate» + «disabled: true» — штатный override DSH (плагин выключен в
# настройках), это НЕ оверлей: её трогать нельзя.
OVERLAY_PATCH=""
OVERLAY_PATCH_BAD=""
OVERLAY_DIR_FOUND=""
overlay_patch_block() {  # $1 — патч; 0 — insert-блок verme-gate, 1 — нет, 2 — не читается
    local out
    [ -e "$1" ] || return 1
    [ -r "$1" ] || return 2
    out="$(awk '
        /^[[:space:]]*#/ { next }
        /^[[:space:]]*-[[:space:]]*(insert|remove|replace|modify):[[:space:]]*$/ {
            if (inblk && found) { print "yes"; printed = 1; exit }
            inblk = ($0 ~ /insert:/); found = 0; next
        }
        inblk && /^[[:space:]]*-?[[:space:]]*id:[[:space:]]*verme-gate[[:space:]]*$/ { found = 1 }
        inblk && index($0, "plugins/verme-gate/") { found = 1 }
        END { if (!printed && inblk && found) print "yes" }
    ' "$1" 2>/dev/null)" || return 2
    [ "$out" = "yes" ] && return 0
    return 1
}
overlay_scan() {  # $1 — дом DSH; заполняет OVERLAY_*; 0 — что-то нашлось
    local home="$1" p rc
    OVERLAY_PATCH=""; OVERLAY_PATCH_BAD=""; OVERLAY_DIR_FOUND=""
    [ -n "$home" ] || return 1
    for p in "$home/profiles/$PROFILE_NAME/cordis.patch.yml" "$home/cordis.patch.yml"; do
        [ -e "$p" ] || continue
        rc=0
        overlay_patch_block "$p" || rc=$?
        case "$rc" in
            0) OVERLAY_PATCH="$p" ;;
            2) OVERLAY_PATCH_BAD="$p" ;;
        esac
    done
    if [ -e "$home/plugins/verme-gate" ]; then OVERLAY_DIR_FOUND="$home/plugins/verme-gate"; fi
    [ -n "$OVERLAY_PATCH$OVERLAY_PATCH_BAD$OVERLAY_DIR_FOUND" ]
}
overlay_report() {  # печатает, что именно найдено
    if [ -n "$OVERLAY_PATCH" ]; then warn "оверлей: insert-блок verme-gate в патче $OVERLAY_PATCH"; fi
    if [ -n "$OVERLAY_PATCH_BAD" ]; then warn "патч $OVERLAY_PATCH_BAD не читается — проверьте права: оверлей мог остаться незамеченным"; fi
    if [ -n "$OVERLAY_DIR_FOUND" ]; then warn "оверлей: каталог $OVERLAY_DIR_FOUND"; fi
    return 0
}
overlay_die() {  # $1 — патч (для команды бэкапа), $2 — каталог оверлея
    local p="$1" d="$2" ts
    ts="$(date +%Y%m%d-%H%M%S)"
    warn "установка через патч исключена: cordis.patch.yml правит только DSH, установщик его не трогает"
    warn "как снять вручную:"
    warn "  1) остановите DSH"
    if [ -n "$p" ]; then warn "  2) cp \"$p\" \"$p.bak-$ts\""; fi
    if [ -n "$p" ]; then warn "  3) удалите из патча блок «- insert:» с id: verme-gate (запись «- id: verme-gate» + disabled — штатный override, её не трогайте)"; fi
    if [ -n "$d" ]; then warn "  4) удалите каталог \"$d\""; fi
    warn "  5) запустите установщик снова"
    warn "после снятия подключите SSO заново: состояние оверлея лежит в storages/verme-gate.json, у бандла — storages/dsh-mcp-access.json"
    die "остался оверлей — установка остановлена"
}

expand_path() {
    case "$1" in
        "~") printf %s "$HOME" ;;
        "~/"*) printf %s "$HOME/${1#\~/}" ;;
        *) printf %s "$1" ;;
    esac
}
# --check: проверка инвариантов ДО любых изменений. Ничего не создаёт и не пишет в ROOT.
preflight() {
    local bad=0 risky=0 plat probe avail_mb fstype remote_hdr skew
    local kdir mtmp mfile
    kdir=""; [ -f "$0" ] && kdir="$(cd "$(dirname "$0")" && pwd)"
    mtmp="$(mktemp -d "${TMPDIR:-/tmp}/verme-gate-preflight.XXXXXX")" || die "не могу создать private preflight temp"
    mfile="$mtmp/manifest.txt"
    if [ -n "$kdir" ] && [ -f "$kdir/manifest.txt" ]; then mfile="$kdir/manifest.txt"
    elif [ -f "$ROOT/manifest.txt" ]; then mfile="$ROOT/manifest.txt"
    elif [ "$OFFLINE" = 1 ]; then mfile=""
    elif ! curl -fsSL --connect-timeout 8 --max-time 25 "$BASE/manifest.txt" -o "$mfile" 2>/dev/null; then mfile=""; fi
    cm() { [ -n "$mfile" ] && sed -n "s|^$1=||p" "$mfile" | head -1; }
    say "verme-gate: проверка перед установкой (ничего не меняется)"
    note "каталог: $ROOT"
    note "дом: $HOME_MODE, профиль: $PROFILE_NAME"

    case "$(uname -s 2>/dev/null || echo unknown)" in
        Linux) plat="linux-x64"; [ "$(uname -m 2>/dev/null)" = "aarch64" ] && plat="linux-arm64" ;;
        Darwin) plat="darwin-x64"; [ "$(uname -m 2>/dev/null)" = "arm64" ] && plat="darwin-arm64" ;;
        *) plat="" ;;
    esac
    # «поддерживается» — это не только uname, но и наличие пакета node в манифесте: раньше
    # preflight обещал macOS «поддерживается», а установка падала на «в манифесте нет node».
    if [ -z "$plat" ]; then
        warn "платформа $(uname -s 2>/dev/null)/$(uname -m 2>/dev/null) не поддерживается"; bad=$((bad+1))
    elif [ -z "$mfile" ]; then
        warn "манифест не получен ($BASE/manifest.txt): пины и платформу проверить нельзя"; bad=$((bad+1))
    elif [ -z "$(cm "node.$plat.url")" ]; then
        warn "платформа $plat: в манифесте этой сборки кита нет пакета node для неё"; bad=$((bad+1))
    else
        note "платформа: $plat — поддерживается"
    fi

    # 2. права и место: ROOT может ещё не существовать — идём вверх до существующего предка
    probe="$ROOT"; while [ ! -e "$probe" ] && [ "$probe" != "/" ]; do probe="$(dirname "$probe")"; done
    if [ -w "$probe" ]; then note "права на запись: есть ($probe)"; else warn "нет прав на запись в $probe"; bad=$((bad+1)); fi
    avail_mb="$(df -Pk "$probe" 2>/dev/null | awk 'NR==2 {print int($4/1024)}')"
    if [ -n "${avail_mb:-}" ]; then
        if [ "$avail_mb" -ge 3500 ]; then note "свободно ${avail_mb} МБ — хватает (нужно ~3500)"; else warn "свободно ${avail_mb} МБ, нужно ~3500 МБ"; bad=$((bad+1)); fi
    fi
    # GNU df знает -T, в BSD/macOS этого ключа нет: там проверка просто пропускается
    fstype="$(df -PT "$probe" 2>/dev/null | awk 'NR==2 {print $2}')"
    case "${fstype:-}" in nfs*|cifs*|9p*) warn "каталог на сетевой ФС (${fstype}): будет очень медленно"; risky=$((risky+1)) ;; esac
    case "$ROOT" in *OneDrive*|*Dropbox*|*YandexDisk*|*"Google Диск"*) warn "каталог внутри облачной папки — node_modules там ломается"; risky=$((risky+1)) ;; esac

    if [ "$OFFLINE" != 1 ]; then
    # 3. часы: расхождение ломает TLS
    remote_hdr="$(curl -fsSI --noproxy '*' --connect-timeout 8 --max-time 12 "$BASE/manifest.txt" 2>/dev/null | sed -n 's/^[Dd]ate: //p' | head -1 | tr -d '\r')"
    if [ -n "${remote_hdr:-}" ]; then
        local rtime
        # date -d reads its OPERAND, never stdin: the old "printf | date -d -" made the skew
        # seconds-since-midnight-UTC. Parse the header directly; macOS has no -d, only -j -f.
        rtime="$(date -u -d "$remote_hdr" +%s 2>/dev/null \
            || date -j -f '%a, %d %b %Y %H:%M:%S GMT' "$remote_hdr" +%s 2>/dev/null || true)"
        if [ -z "${rtime:-}" ]; then
            warn "часы: не удалось разобрать Date от шлюза — проверка пропущена"
        else
            skew=$(( $(date -u +%s) - rtime )); [ "$skew" -lt 0 ] && skew=$(( -skew ))
            if [ "$skew" -le 300 ]; then note "часы: расхождение со шлюзом ${skew} с — норма"; else warn "часы расходятся со шлюзом на ${skew} с: TLS будет ругаться"; bad=$((bad+1)); fi
        fi
    fi

    # 4. шлюз: напрямую, потом через прокси из окружения
    if curl -fsS --noproxy '*' --connect-timeout 8 --max-time 20 -o /dev/null "$BASE/manifest.txt" 2>/dev/null; then
        note "шлюз: доступен напрямую"
    elif curl -fsS --connect-timeout 8 --max-time 20 -o /dev/null "$BASE/manifest.txt" 2>/dev/null; then
        note "шлюз: доступен только через прокси из окружения"; risky=$((risky+1))
    else
        local code
        code="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 8 --max-time 20 "$BASE/manifest.txt" 2>/dev/null || echo 000)"
        warn "шлюз недоступен (код $code): установка не сможет скачать архив"; bad=$((bad+1))
    fi

    # 5. прокси в окружении: типичная причина 403 (выход за границей)
    if [ -n "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}${ALL_PROXY:-}${all_proxy:-}" ]; then
        warn "в окружении задан прокси (HTTPS_PROXY/…) — часть запросов пойдёт через него"; risky=$((risky+1))
    fi

    # 6. зеркало node и npm-реестр: без них установка встанет
    local mirror
    mirror="$(cm "node.$plat.mirror" || true)"
    if [ -z "$mirror" ]; then
        if [ -z "$mfile" ]; then note "зеркало node: не проверяю — манифеста нет"
        else note "зеркало node: не задано в манифесте (загрузка пойдёт напрямую)"
        fi
    elif curl -fsS --noproxy '*' --connect-timeout 8 --max-time 20 -o /dev/null -r 0-1024 "$mirror" 2>/dev/null; then
        note "зеркало node: доступно"
    else
        warn "зеркало node недоступно — загрузка пойдёт с nodejs.org (может быть закрыт)"; risky=$((risky+1))
    fi
    if curl -fsS --noproxy '*' --connect-timeout 8 --max-time 20 -o /dev/null "https://registry.npmjs.org/" 2>/dev/null; then
        note "npm-реестр: доступен напрямую"
    else
        warn "npm-реестр напрямую недоступен — pnpm/dsh будут ставиться через прокси или не встанут"; risky=$((risky+1))
    fi

    else note "offline: сетевые preflight probes отключены"; fi

    # 7. существующие дома DSH и их pnpm: главный источник отказа в режиме --home=existing
    local h major ours_major state_home
    ours_major="$(cm pnpm.version | cut -d. -f1)"
    # куда именно ляжет плагин: в режиме existing дом выбирается так же, как ниже в установке
    local target=""
    case "$HOME_MODE" in
        isolated) target="" ;;
        existing) if [ -n "${DSH_HOME:-}" ]; then target="$DSH_HOME"; elif [ -d "$HOME/.dsh-021" ]; then target="$HOME/.dsh-021"; elif [ -d "$HOME/.dsh" ]; then target="$HOME/.dsh"; fi ;;
        *) target="$(expand_path "$HOME_MODE")" ;;
    esac
    # 8. оверлей: установка через патч исключена, на его следы установщик останавливается
    local ovl_target="$target"
    if [ -z "$ovl_target" ]; then ovl_target="$ROOT/home/.dsh"; fi
    if overlay_scan "$ovl_target"; then
        overlay_report
        warn "снимите оверлей вручную, иначе установка остановится (инструкция — в выводе установки)"; bad=$((bad+1))
    fi

    local seen=" "
    for h in "$target" "${DSH_HOME:-}" "$HOME/.dsh-021" "$HOME/.dsh-020" "$HOME/.dsh"; do
        [ -n "$h" ] && [ -d "$h" ] || continue
        case "$seen" in *" $h "*) continue ;; esac
        seen="$seen$h "
        major=""
        local my_meta="$h/profiles/$PROFILE_NAME/node_modules/.modules.yaml"
        [ -f "$my_meta" ] || my_meta="$h/profiles/$PROFILE_NAME/.modules.yaml"
        if [ -f "$my_meta" ]; then
            major="$(sed -n 's/.*"packageManager": *"pnpm@\([0-9]*\).*/\1/p' "$my_meta" | head -1)"
        fi
        [ -n "$major" ] || major="неизвестен"
        note "дом $h: pnpm ${major}, профилей $(ls "$h/profiles" 2>/dev/null | grep -vc node_modules || echo 0), сессий $(find "$h/sessions" -type f 2>/dev/null | wc -l)"
        if [ "$HOME_MODE" != "isolated" ] && [ -n "$target" ] && [ "$h" = "$target" ] && [ "$major" != "неизвестен" ] && [ "$major" != "$ours_major" ]; then
            warn "в этом доме pnpm ${major}, а установщик везёт ${ours_major}: pnpm не даст менять мажор — будет отказ"; bad=$((bad+1))
        fi
    done

    # 8. прошлая установка в этот же ROOT
    if [ -f "$ROOT/verme-gate.state" ]; then
        note "уже стоит: $(sed -n 's/^PLUGIN=//p' "$ROOT/verme-gate.state") в $ROOT — это будет обновление"
    fi

    # 9. запущенный DSH держит файлы профиля (на Windows — блокировка)
    if command -v pgrep >/dev/null 2>&1 && pgrep -f "$ROOT/tools/dsh/current" >/dev/null 2>&1; then
        warn "из $ROOT уже запущен DSH — закройте его перед обновлением"; risky=$((risky+1))
    fi

    # 10. пины манифеста: если ключей нет, дальше идти незачем
    local k
    if [ -z "$mfile" ]; then
        note "пины: не проверяю — манифест не получен"
    else
        for k in plugin.version plugin.sha256 node.version pnpm.version dsh.version; do
            if [ -n "$(cm "$k" || true)" ]; then note "пин $k: есть"; else warn "в манифесте нет $k"; bad=$((bad+1)); fi
        done
    fi

    say ""
    if [ "$bad" -gt 0 ]; then
        warn "итог: установка не пройдёт без исправления ($bad блок.)"
        rm -rf "$mtmp"
        return 1
    fi
    if [ "$risky" -gt 0 ]; then note "итог: можно ставить, но есть $risky предупреждений"; else note "итог: всё в порядке"; fi
    rm -rf "$mtmp" 2>/dev/null || true
    return 0
}


# Existing links below ROOT are rejected except checked runtime current links.
assert_managed_path() {
    local path="$1" rest part cursor="$ROOT"
    case "$path" in "$ROOT"/*) rest="${path#"$ROOT"/}" ;; *) die "путь вне root: $path" ;; esac
    while [ -n "$rest" ]; do
        part="${rest%%/*}"
        case "$part" in ''|.|..) die "небезопасный путь: $path" ;; esac
        cursor="$cursor/$part"
        [ ! -L "$cursor" ] || die "symlink в управляемом пути: $cursor"
        case "$rest" in */*) rest="${rest#*/}" ;; *) rest="" ;; esac
    done
}
assert_no_links() {
    local first
    [ -d "$1" ] || return 0
    first="$(find "$1" -type l -print -quit)" || die "не могу проверить symlinks: $1"
    [ -z "$first" ] || die "symlink в cache/releases: $first"
}
validate_manifest() {
    # Validation cannot depend on Node: the private runtime may not exist yet.
    local out rc=0
    out="$(LC_ALL=C awk -v platform="$PLAT" '
      function bad(s) { print "invalid manifest: " s > "/dev/stderr"; failed=1 }
      function need(k) { if (!(k in v) || v[k]=="") bad("missing " k) }
      function semver(s) { return s ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$/ }
      function sha(s) { return length(s)==64 && s !~ /[^0-9a-fA-F]/ }
      # No slash inside a bracket class: awk implementations that end a regex literal at the first
      # slash (macOS BWK awk, busybox awk) would truncate the class and fail to compile it.
      function url(s, n,a) { n=split(s,a,"/"); return n>=4 && a[1] ~ /^https?:$/ && a[3] ~ /^[A-Za-z0-9.:-]+$/ && s !~ /\.\.\// }
      /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
      {
        pos=index($0,"="); if (!pos) { bad("expected key=value"); next }
        k=substr($0,1,pos-1); value=substr($0,pos+1)
        if (k !~ /^[A-Za-z0-9.-]+$/ || value ~ /[[:cntrl:]]/) bad("invalid characters")
        if (k in v) bad("duplicate " k)
        v[k]=value
      }
      END {
        n=split("plugin.version plugin.file plugin.sha256 updater.version updater.file updater.sha256 node.version pnpm.version pnpm.package dsh.version dsh.package", required," ")
        for(i=1;i<=n;i++) need(required[i])
        if (v["plugin.version"] !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) bad("plugin.version")
        if (v["plugin.file"] != "verme-gate-" v["plugin.version"] ".tar.gz") bad("plugin.file")
        if (!sha(v["plugin.sha256"])) bad("plugin.sha256")
        if (v["updater.version"] !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) bad("updater.version")
        if (v["updater.file"] != "verme-updater-" v["updater.version"] ".tar.gz") bad("updater.file")
        if (!sha(v["updater.sha256"])) bad("updater.sha256")
        if (!semver(v["node.version"]) || !semver(v["pnpm.version"]) || !semver(v["dsh.version"])) bad("runtime version")
        if (v["pnpm.package"] != "pnpm" || v["dsh.package"] != "@deepseek-ai/dsh") bad("runtime package")
        p="node." platform; need(p ".url"); need(p ".sha256"); need(p ".kind")
        for(k in v) {
          if (k ~ /^node\..*\.sha256$/ && !sha(v[k])) bad(k)
          if (k ~ /^node\..*\.(url|mirror)$/ && !url(v[k])) bad(k)
          if (k ~ /^node\..*\.kind$/ && v[k]!="tar.xz" && v[k]!="tar.gz" && v[k]!="zip") bad(k)
        }
        exit failed ? 1 : 0
      }' "$1" 2>&1)" || rc=$?
    if [ "$rc" -eq 0 ]; then return 0; fi
    printf '%s\n' "$out" >&2
    # A non-zero exit without a verdict means awk itself failed (e.g. a regex it cannot compile):
    # reporting that as "invalid manifest" sends the user hunting the wrong thing.
    case "$out" in
        *"invalid manifest: "*) return 1 ;;
    esac
    die "не могу проверить манифест: awk завершился с кодом $rc (неподдерживаемый awk?)"
}
acquire_lock() {
    local path="$1" owner current prior_root stale="$1.stale.$$"
    [ ! -L "$path" ] || die "symlink lock: $path"
    if ! mkdir "$path" 2>/dev/null; then
        [ -f "$path/pid" ] && [ ! -L "$path/pid" ] || die "lock без владельца: $path; проверьте незавершённую установку"
        owner="$(< "$path/pid")"
        case "$owner" in ''|*[!0-9]*) die "invalid lock: $path" ;; esac
        kill -0 "$owner" 2>/dev/null && die "lock занят процессом $owner: $path"
        if [ "${2:-root}" = profile ] && [ -f "$path/root" ]; then
            prior_root="$(< "$path/root")"
            if [ "$prior_root" != "$ROOT" ] && [ -d "$prior_root/.installer-transaction" ]; then
                die "profile lock: сначала recovery прежнего root $prior_root"
            fi
        fi
        # Serialize stale-lock reclamation too; never delete a newly acquired lock.
        mkdir "$path/reclaim" 2>/dev/null || die "lock recovery уже выполняется: $path"
        current="$(< "$path/pid")"
        if [ "$current" != "$owner" ] || kill -0 "$current" 2>/dev/null; then
            rmdir "$path/reclaim"; die "lock изменился: $path"
        fi
        [ ! -e "$stale" ] && [ ! -L "$stale" ] || die "stale lock destination exists"
        mv "$path" "$stale" || die "не могу отделить stale lock: $path"
        mkdir "$path" || die "lock занят: $path"
        rm -rf "$stale"
    fi
    chmod 700 "$path"
    printf '%s\n' "$ROOT" > "$path/root"
    printf '%s\n' "$$" > "$path/pid"
}
release_lock() {
    local path="$1"
    [ -n "$path" ] || return 0
    if [ -f "$path/pid" ] && [ "$(< "$path/pid")" = "$$" ]; then rm -f "$path/pid" "$path/root"; rmdir "$path"; fi
}

# Snapshot only the target profile and installer-owned pointers/files, never HOME.
# No profile or runtime mutation is allowed before the active journal marker.
transaction_begin() {
    [ "$DRY_RUN" = 0 ] || die "transaction during dry-run"
    [ ! -e "$TXN" ] || die "незавершённая transaction: $TXN"
    mkdir -m 700 "$TXN"
    printf '%s\n' "$HOME_DIR" > "$TXN/home"
    printf '%s\n' "$PROFILE_NAME" > "$TXN/profile-name"
    if [ -d "$PROFILE_DIR" ]; then run_with_progress "$TXN" "$LOGS/snapshot.log" cp -pPR "$PROFILE_DIR" "$TXN/profile" || die "profile snapshot failed"; fi
    if [ -e "$STATE" ]; then cp -pP "$STATE" "$TXN/state"; fi
    if [ -e "$ROOT/manifest.txt" ]; then cp -pP "$ROOT/manifest.txt" "$TXN/manifest"; fi
    cp -pPR "$BIN" "$TXN/bin"
    local name
    for name in node pnpm dsh; do
        if [ -L "$TOOLS/$name/current" ]; then cp -pP "$TOOLS/$name/current" "$TXN/current-$name"; fi
    done
    : > "$TXN/ready"
    : > "$TXN/active"
}
transaction_restore() {
    [ -f "$TXN/active" ] || return 0
    warn "rollback: восстанавливаю профиль $PROFILE_DIR; journal: $TXN"
    [ "$(< "$TXN/home")" = "$HOME_DIR" ] && [ "$(< "$TXN/profile-name")" = "$PROFILE_NAME" ] || return 1
    rm -rf "$PROFILE_DIR" || return 1
    if [ -d "$TXN/profile" ]; then
        mkdir -p "$(dirname "$PROFILE_DIR")" || return 1
        run_with_progress "$PROFILE_DIR" "$LOGS/snapshot.log" cp -pPR "$TXN/profile" "$PROFILE_DIR" || return 1
        if [ -f "$TXN/profile/package.json" ]; then cmp -s "$TXN/profile/package.json" "$PROFILE_DIR/package.json" || return 1; fi
    else
        rmdir "$HOME_DIR/profiles" 2>/dev/null || true
    fi
    local name
    for name in node pnpm dsh; do
        if [ -L "$TXN/current-$name" ]; then
            mkdir -p "$TOOLS/$name" || return 1
            cp -pP "$TXN/current-$name" "$WORK/restore-$name" || return 1
            replace_link "$WORK/restore-$name" "$TOOLS/$name/current" || return 1
        else
            rm -f "$TOOLS/$name/current" || return 1
        fi
    done
    rm -rf "$BIN" || return 1
    cp -pPR "$TXN/bin" "$BIN" || return 1
    if [ -f "$TXN/state" ]; then cp -pP "$TXN/state" "$STATE" || return 1; else rm -f "$STATE" || return 1; fi
    if [ -f "$TXN/manifest" ]; then cp -pP "$TXN/manifest" "$ROOT/manifest.txt" || return 1; else rm -f "$ROOT/manifest.txt" || return 1; fi
    if [ -f "$TXN/created-runtime" ]; then
        while IFS= read -r created; do
            case "$created" in "$TOOLS/node/"*|"$TOOLS/pnpm/"*|"$TOOLS/dsh/"*) assert_managed_path "$created"; rm -rf "$created" || return 1 ;; *) return 1 ;; esac
        done < "$TXN/created-runtime"
    fi
    note "rollback: предыдущий профиль и current восстановлены"
}
transaction_commit() {
    # Rename is the commit point; interrupted deletion of committed data is harmless.
    if [ -d "$TXN" ]; then mv "$TXN" "$WORK/committed"; rm -rf "$WORK/committed"; fi
}
cleanup() {
    local rc=$?
    trap - EXIT INT TERM
    set +e
    if declare -F stop_owned >/dev/null; then stop_owned; fi
    if [ -n "$TXN" ] && [ -d "$TXN" ]; then
        if transaction_restore; then rm -rf "$TXN"; else
            warn "ROLLBACK FAILED: сохранён journal $TXN; повторите с тем же --home/--profile"
            rc=1
        fi
    fi
    release_lock "$PROFILE_LOCK"
    release_lock "$ROOT_LOCK"
    [ -z "$WORK" ] || rm -rf "$WORK"
    exit "$rc"
}

if [ -z "$ROOT" ]; then
    if [ -n "${XDG_DATA_HOME:-}" ]; then ROOT="$XDG_DATA_HOME/verme-gate"; else ROOT="$HOME/.local/share/verme-gate"; fi
fi
ROOT="$(expand_path "$ROOT")"
case "$ROOT" in /*) ;; *) ROOT="$PWD/$ROOT" ;; esac
ROOT="$(printf %s "$ROOT" | sed 's:/*$::')"
case "$ROOT" in *$'\n'*|*$'\r'*) die "invalid root path" ;; esac
[ -n "$ROOT" ] || die "пустой --root"
case "$ROOT" in /|"$HOME") die "опасный root: $ROOT" ;; esac
[ ! -L "$ROOT" ] || die "root не должен быть symlink"
if [ "$CHECK" = "1" ]; then preflight; exit $?; fi

[[ "$PROFILE_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || die "небезопасное имя профиля"
umask 077
mkdir -p "$ROOT" 2>/dev/null || die "не могу создать каталог установки: $ROOT"
ROOT="$(cd "$ROOT" && pwd -P)" || die "не могу войти в $ROOT"
case "$ROOT" in /|"$HOME") die "опасный canonical root: $ROOT" ;; esac
ROOT_LOCK=""; PROFILE_LOCK=""; TXN=""; WORK=""; OWNED_PIDS=""
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Monitor mode assigns each owned command its own process group on Bash/macOS.
set -m
acquire_lock "$ROOT/.installer.lock"
ROOT_LOCK="$ROOT/.installer.lock"
WORK="$(mktemp -d "$ROOT/.installer-work.XXXXXX")"
RUN_ID="$(basename "$WORK")"
CACHE="$ROOT/cache"; TOOLS="$ROOT/tools"; RELEASES="$ROOT/releases"
LOGS="$ROOT/logs"; BIN="$ROOT/bin"; STATE="$ROOT/verme-gate.state"
for path in "$CACHE" "$TOOLS" "$RELEASES" "$LOGS" "$BIN" "$STATE" "$ROOT/manifest.txt" "$ROOT/.installer-transaction"; do assert_managed_path "$path"; done
assert_no_links "$CACHE"
assert_no_links "$RELEASES"
if [ "$DRY_RUN" = 0 ]; then mkdir -p "$CACHE" "$TOOLS" "$RELEASES" "$LOGS" "$BIN"; else LOGS="$WORK/logs"; mkdir "$LOGS"; fi
TMP="$WORK"
export TMPDIR="$TMP" TEMP="$TMP" TMP="$TMP"
export npm_config_cache="$CACHE/npm"
export npm_config_prefix=""
export PNPM_HOME="$TOOLS/pnpm"

say "verme-gate: установка"
note "каталог: $ROOT"

OS="$(uname -s 2>/dev/null || echo unknown)"
case "$OS" in
    Linux) PLAT="linux-x64"; [ "$(uname -m)" = "aarch64" ] && PLAT="linux-arm64" ;;
    Darwin) PLAT="darwin-x64"; [ "$(uname -m)" = "arm64" ] && PLAT="darwin-arm64" ;;
    *) PLAT="unknown" ;;
esac

KIT_DIR=""
if [ -f "$0" ]; then KIT_DIR="$(cd "$(dirname "$0")" && pwd)"; fi
MANIFEST="$WORK/manifest.txt"
select_manifest() {
    local candidate="$WORK/manifest.candidate"
    assert_managed_path "$LOGS/download.log"
    note "проверка опубликованного релиза: $BASE/manifest.txt (offline=$OFFLINE)"
    if [ "$OFFLINE" != 1 ] && run_with_progress "$WORK" "$LOGS/download.log" curl -fsSL --connect-timeout 8 --max-time 30 --max-filesize 1048576 "$BASE/manifest.txt" -o "$candidate"; then
        # A bad response is not a network failure and must never downgrade trust.
        validate_manifest "$candidate" || die "невалидный сетевой manifest; локальный сохранён"
    else
        [ "$OFFLINE" = 1 ] || warn "сетевой отказ: использую явно локальный manifest"
        if [ -f "$KIT_DIR/manifest.txt" ]; then cp "$KIT_DIR/manifest.txt" "$candidate"
        elif [ -f "$ROOT/manifest.txt" ]; then cp "$ROOT/manifest.txt" "$candidate"
        else die "нет локального manifest.txt"; fi
        validate_manifest "$candidate" || die "невалидный локальный manifest"
    fi
    mv "$candidate" "$MANIFEST"
}

# манифест — простой key=value: разбирается без node (иначе курица и яйцо: node ещё не стоит)
mf_get() {
    awk -v key="$1" 'index($0,"=") && substr($0,1,index($0,"=")-1)==key {print substr($0,index($0,"=")+1); exit}' "$MANIFEST"
}

free_node() {
    if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
    if [ -x "$TOOLS/node/current/bin/node" ]; then echo "$TOOLS/node/current/bin/node"; return 0; fi
    return 1
}

sha256_of() {
    # Prints the digest or fails: an empty string must never reach a comparison.
    local out=""
    if command -v sha256sum >/dev/null 2>&1; then out="$(sha256sum "$1" 2>/dev/null || true)"
    elif command -v shasum >/dev/null 2>&1; then out="$(shasum -a 256 "$1" 2>/dev/null || true)"
    elif free_node >/dev/null 2>&1; then
        out="$("$(free_node)" -e 'const c=require("crypto"),fs=require("fs");const h=c.createHash("sha256");h.update(fs.readFileSync(process.argv[1]));process.stdout.write(h.digest("hex"))' "$1" 2>/dev/null || true)"
    fi
    out="${out%%[[:space:]]*}"
    case "$out" in
        *[!0-9A-Fa-f]*|"") return 1 ;;
    esac
    [ "${#out}" -eq 64 ] || return 1
    printf '%s\n' "$out"
}

download() {
    local url="$1" out="$2" mirror="${3:-}"
    assert_managed_path "$out"
    assert_managed_path "$out.part"
    local name; name="$(basename "$out")"; [ "$name" = ".part" ] && name="$(basename "$url")"
    if [ -s "$out" ]; then note "уже в кэше: $name"; return 0; fi
    if [ "$OFFLINE" = "1" ]; then die "offline: нет в кэше $name ($url)"; fi
    note "скачиваю $name"
    # Порядок попыток подобран по стендам: напрямую через зеркало (~8 МБ/с), напрямую с сайта,
    # потом через прокси из окружения (там ~0,2 МБ/с, но иногда только он и пускает).
    # Сумма всё равно сверяется с манифестом, поэтому зеркалу доверять безопасно.
    local -a urls=() modes=()
    if [ -n "$mirror" ]; then urls+=("$mirror"); modes+=("direct"); fi
    urls+=("$url"); modes+=("direct")
    urls+=("$url"); modes+=("proxy")
    if [ -n "$mirror" ]; then urls+=("$mirror"); modes+=("proxy"); fi
    local i
    for i in "${!urls[@]}"; do
        if [ "${modes[$i]}" = "direct" ]; then
            run_with_progress "$CACHE" "$LOGS/download.log" curl -fL --noproxy '*' --connect-timeout 8 --max-time 120 --retry 1 --retry-delay 1 -o "$out.part" "${urls[$i]}" 2>/dev/null || { rm -f "$out.part"; continue; }
        else
            run_with_progress "$CACHE" "$LOGS/download.log" curl -fL --connect-timeout 8 --max-time 120 --retry 1 --retry-delay 1 -o "$out.part" "${urls[$i]}" 2>/dev/null || { rm -f "$out.part"; continue; }
        fi
        mv -f "$out.part" "$out"
        [ "${modes[$i]}" = "direct" ] && note "скачал напрямую: $name"
        return 0
    done
    die "не смог скачать $url"
}

verify_sha() {
    local f="$1" want="$2" what="$3" got
    [[ "$want" =~ ^[0-9a-fA-F]{64}$ ]] || die "для $what нет корректной SHA256"
    [ -f "$f" ] || die "для $what нет файла: $f"
    got="$(sha256_of "$f")" || die "$what: не могу посчитать SHA256 для $f (нет sha256sum/shasum/node?)"
    want="$(printf %s "$want" | tr A-F a-f)"
    if [ "$got" != "$want" ]; then
        case "$f" in
            "$CACHE"/*)
                rm -f "$f"
                die "$what: контрольная сумма не совпала (ожидалось ${want:0:16}…, получено ${got:0:16}…); повреждённый файл удалён из кэша — повторите запуск" ;;
            *) die "$what: контрольная сумма не совпала (ожидалось ${want:0:16}…, получено ${got:0:16}…)" ;;
        esac
    fi
    note "$what: сумма совпала"
}

replace_link() {
    # mv -T on GNU and mv -h on BSD replace the link, never its target directory.
    case "$OS" in
        Darwin) mv -fh "$1" "$2" ;;
        *) mv -fT "$1" "$2" ;;
    esac
}
switch_current() {
    local name="$1" ver="$2" current="$TOOLS/$1/current" temp
    [ -d "$TOOLS/$name/$ver" ] || die "нет runtime: $name/$ver"
    [ ! -e "$current" ] || [ -L "$current" ] || die "current не symlink: $current"
    temp="$TOOLS/$name/current.${RUN_ID:-$$}"
    ln -s "$TOOLS/$name/$ver" "$temp" || die "не могу создать $temp"
    if ! replace_link "$temp" "$current"; then
        rm -f "$temp"
        die "не смог переключить $current; прежняя ссылка сохранена"
    fi
}

commit_runtime() {
    local name="$1" stage="$2" version="$3" dir="$TOOLS/$1/$3.$RUN_ID"
    assert_managed_path "$dir"
    [ ! -e "$dir" ] || die "runtime destination exists: $dir"
    # Record ownership before moving the complete candidate into the managed tree.
    printf '%s\n' "$dir" >> "$TXN/created-runtime"
    mv "$stage" "$dir" || die "не могу сохранить runtime $name"
    switch_current "$name" "$(basename "$dir")"
}
node_package_ok() {
    local package="$1" version="$2" log="$WORK/package-version.log"
    : > "$log"
    run_with_progress "$WORK" "$log" "$TOOLS/node/current/bin/node" -e \
        'const p=require(process.argv[1]);process.exit(p.version===process.argv[2]?0:1)' "$package" "$version" >/dev/null
}
ensure_node() {
    local want url sha kind tarf stage version_log="$WORK/node-version.log"
    want="$(mf_get node.version)"
    if [ -x "$TOOLS/node/current/bin/node" ] && [ "$REPAIR" = 0 ]; then
        if run_with_progress "$TOOLS" "$version_log" "$TOOLS/node/current/bin/node" -v >/dev/null && [ "$(tr -d 'v\r\n' < "$version_log")" = "$want" ]; then
            note "node $want: уже стоит"; return 0
        fi
    fi
    url="$(mf_get "node.$PLAT.url")"; sha="$(mf_get "node.$PLAT.sha256")"; kind="$(mf_get "node.$PLAT.kind")"
    tarf="$CACHE/$(basename "$url")"; assert_managed_path "$tarf"
    download "$url" "$tarf" "$(mf_get "node.$PLAT.mirror")"
    verify_sha "$tarf" "$sha" "node $want"
    stage="$WORK/node-stage"; mkdir "$stage"; mkdir -p "$TOOLS/node"
    case "$kind" in
        tar.xz) run_with_progress "$stage" "$LOGS/node-extract.log" tar -xJf "$tarf" -C "$stage" --strip-components=1 ;;
        tar.gz) run_with_progress "$stage" "$LOGS/node-extract.log" tar -xzf "$tarf" -C "$stage" --strip-components=1 ;;
        *) die "unsupported node archive on Bash: $kind" ;;
    esac
    [ -x "$stage/bin/node" ] && [ -x "$stage/bin/npm" ] || die "в архиве node нет bin/node или npm"
    : > "$version_log"
    run_with_progress "$stage" "$version_log" "$stage/bin/node" -v >/dev/null || die "node candidate failed"
    [ "$(tr -d 'v\r\n' < "$version_log")" = "$want" ] || die "неверная версия node"
    commit_runtime node "$stage" "$want"
    note "node $want: готов"
}

# npm молчит до конца, а dsh — это сотни мегабайт и десятки тысяч файлов: на медленном
# канале шаг выглядит зависшим (жалоба 2026-11-09). Печатаем рост каталога каждые 10 с.
dir_kb() { if [ -d "$1" ]; then du -sk "$1" 2>/dev/null | awk '{print $1}'; else echo 0; fi; }
owned_register() {
    local pid="$1"
    OWNED_PIDS="${OWNED_PIDS:-} $pid"
    if [ -n "${TXN:-}" ] && [ -f "$TXN/active" ]; then
        ps -o lstart= -p "$pid" > "$TXN/child-$pid" || true
    fi
}
owned_forget() {
    local pid="$1" p remaining=""
    for p in ${OWNED_PIDS:-}; do [ "$p" = "$pid" ] || remaining="$remaining $p"; done
    OWNED_PIDS="$remaining"
    [ -z "${TXN:-}" ] || rm -f "$TXN/child-$pid"
}
start_owned() {
    local out="$1" gate owner=$$; shift
    gate="$(mktemp -d "$(dirname "$out")/.start.XXXXXX")" || return 1
    set -m
    (
        # The child cannot mutate a profile before its PID is in the journal.
        while [ ! -f "$gate/go" ]; do
            kill -0 "$owner" 2>/dev/null || exit 125
            sleep 0.05
        done
        rm -f "$gate/go"; rmdir "$gate"
        "$@"
    # stdin must not be inherited: under "curl ... | bash" a child that reads fd 0 eats the rest of
    # the script, and bash resumes at the wrong offset (silently, exit 0).
    ) >> "$out" 2>&1 < /dev/null &
    OWNED_PID=$!
    owned_register "$OWNED_PID"
    : > "$gate/go"
}
stop_child() {
    local pid="$1" i
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    kill -TERM -- "-$pid" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.1
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    owned_forget "$pid"
}
stop_owned() {
    local pid
    for pid in ${OWNED_PIDS:-}; do stop_child "$pid"; done
}
recover_children() {
    local record pid stamp current
    for record in "$TXN"/child-*; do
        [ -f "$record" ] || continue
        pid="${record##*-}"
        case "$pid" in ''|*[!0-9]*) die "invalid process journal" ;; esac
        stamp="$(< "$record")"; current="$(ps -o lstart= -p "$pid" 2>/dev/null || true)"
        # Never signal an unrelated process after PID reuse.
        if [ -n "$current" ] && [ "$current" != "$stamp" ]; then
            warn "PID $pid уже переиспользован; не посылаю сигнал"
        else stop_child "$pid"; fi
    done
}
run_with_progress() {
    local watch="$1" out="$2" start prev cur pid label rc=0 last=0 limit="${VERME_GATE_COMMAND_TIMEOUT:-900}"
    shift 2
    [[ "$limit" =~ ^[1-9][0-9]*$ ]] && [ "$limit" -le 3600 ] || die "invalid command timeout"
    start_owned "$out" "$@"
    pid=$OWNED_PID; start=$SECONDS; prev="$(dir_kb "$watch")"; label="$(basename "$out")"
    while kill -0 "$pid" 2>/dev/null; do
        # SECONDS is integer wall time: >= can expire almost a second early.
        # Round the deadline up; commands retain their full budget (+ at most 1s).
        if [ "$((SECONDS - start))" -gt "$limit" ]; then
            warn "deadline ${limit}s: $*; лог: $out"
            stop_child "$pid"; return 124
        fi
        if [ "$((SECONDS - start - last))" -ge 10 ]; then
            cur="$(dir_kb "$watch")"; last=$((SECONDS - start))
            note "$(date '+%H:%M:%S') операция выполняется: ${last} с, $((cur / 1024)) МБ; этап: $label; лог: $out"
            prev="$cur"
        fi
        sleep 0.1
    done
    wait "$pid" || rc=$?
    # A command can leave descendants even after its own successful exit.
    stop_child "$pid"
    note "команда завершилась за $((SECONDS - start)) с, код $rc; лог: $out"
    return "$rc"
}

# npm install с повтором «без прокси из окружения»: на стендах HTTP(S)_PROXY часто
# указывает на мёртвый локальный прокси, и первая попытка падает ECONNREFUSED.
npm_install() {
    local prefix="$1" spec="$2" log="$3" nodebin="$TOOLS/node/current/bin"
    if [ "$OFFLINE" = 1 ]; then
        note "offline: npm использует только локальный кэш; scripts и update notifier выключены"
        run_with_progress "$ROOT" "$log" env PATH="$nodebin:$PATH" npm_config_offline=true \
            npm_config_update_notifier=false npm_config_ignore_scripts=true \
            "$nodebin/npm" install --prefix "$prefix" "$spec" --offline --ignore-scripts --no-audit --no-fund --loglevel=error
        return $?
    fi
    # Retry transport, not state: npm only writes into a private candidate prefix.
    if run_with_progress "$ROOT" "$log" env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy -u ALL_PROXY -u all_proxy \
        PATH="$nodebin:$PATH" npm_config_store_dir="$ROOT/store" npm_config_update_notifier=false \
        "$nodebin/npm" install --prefix "$prefix" "$spec" --no-audit --no-fund --loglevel=error; then return 0; fi
    note "сеть: напрямую не вышло — повтор через прокси; лог: $log"
    run_with_progress "$ROOT" "$log" env PATH="$nodebin:$PATH" npm_config_store_dir="$ROOT/store" npm_config_update_notifier=false \
        "$nodebin/npm" install --prefix "$prefix" "$spec" --no-audit --no-fund --loglevel=error
}

write_pnpm_shim() {
    local cjs="$TOOLS/pnpm/current/node_modules/pnpm/bin/pnpm.cjs"
    [ -f "$cjs" ] || die "не нашёл pnpm.cjs"
    printf '#!/usr/bin/env bash\nexec %q %q "$@"\n' "$TOOLS/node/current/bin/node" "$cjs" > "$WORK/pnpm-shim"
    chmod +x "$WORK/pnpm-shim"
    mv -f "$WORK/pnpm-shim" "$BIN/pnpm"
}

ensure_package_runtime() {
    local name="$1" package="$2" entry="$3" want="$4" stage="$WORK/$1-stage" dir
    dir="$TOOLS/$name/current"
    if [ "$REPAIR" = 0 ] && [ -f "$dir/node_modules/$package/$entry" ] && node_package_ok "$dir/node_modules/$package/package.json" "$want"; then
        note "$name $want: уже стоит"; return 0
    fi
    dir="$TOOLS/$name/$want"
    if [ "$REPAIR" = 0 ] && [ -f "$dir/node_modules/$package/$entry" ] && node_package_ok "$dir/node_modules/$package/package.json" "$want"; then
        switch_current "$name" "$want"; return 0
    fi
    mkdir "$stage"; mkdir -p "$TOOLS/$name"
    note "ставлю $package@$want; лог: $LOGS/npm-$name.log"
    npm_install "$stage" "$package@$want" "$LOGS/npm-$name.log" || die "не удалось поставить $name (offline требует полный локальный npm cache)"
    [ -f "$stage/node_modules/$package/$entry" ] || die "$name candidate без $entry"
    node_package_ok "$stage/node_modules/$package/package.json" "$want" || die "неверная версия $name candidate"
    commit_runtime "$name" "$stage" "$want"
}
ensure_pnpm() {
    ensure_package_runtime pnpm "$(mf_get pnpm.package)" bin/pnpm.cjs "$(mf_get pnpm.version)"
    write_pnpm_shim
}
ensure_dsh() {
    ensure_package_runtime dsh "$(mf_get dsh.package)" lib/bin.js "$(mf_get dsh.version)"
}

DSH_BIN_PATH() { printf %s "$TOOLS/dsh/current/node_modules/@deepseek-ai/dsh/lib/bin.js"; }
# store, которым ставили дом (из node_modules/.modules.yaml профиля); пусто — не навязываем
home_store() {
    sed -n 's/.*"storeDir": *"\([^"]*\)".*/\1/p' \
        "$1/profiles/$PROFILE_NAME/node_modules/.modules.yaml" 2>/dev/null | head -1
}

# Свой pnpm-store можно навязывать только изолированному дому. Чужой дом уже связан со
# store, которым его ставили; попытка подсунуть другой store ломает plugin add.
Dsh() {
    local extra=() offline_flag=false ignore_scripts=false
    if [ "$OFFLINE" = 1 ]; then offline_flag=true; ignore_scripts=true; fi
    if [ -n "${DSH_STORE:-}" ]; then
        extra=("npm_config_store_dir=$DSH_STORE" "npm_config_cache=$CACHE/npm")
    fi
    env PATH="$TOOLS/node/current/bin:$TOOLS/pnpm/current:$BIN:$PATH" DSH_HOME="$HOME_DIR" \
        npm_config_offline="$offline_flag" npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false \
        npm_config_ignore_scripts="$ignore_scripts" PNPM_DISABLE_SELF_UPDATE_CHECK=true COREPACK_ENABLE_NETWORK=0 \
        ${extra[@]+"${extra[@]}"} "$TOOLS/node/current/bin/node" "$(DSH_BIN_PATH)" "$@"
}

case "$HOME_MODE" in
    isolated) HOME_DIR="$ROOT/home/.dsh"; DSH_STORE="$ROOT/store" ;;
    existing)
        # явно заданный DSH_HOME главнее автопоиска; несуществующий — ошибка, а не тихий откат
        if [ -n "${DSH_HOME:-}" ]; then
            [ -d "$DSH_HOME" ] || die "--home=existing: каталог DSH_HOME=$DSH_HOME не существует"
            HOME_DIR="$DSH_HOME"
        elif [ -d "$HOME/.dsh-021" ]; then HOME_DIR="$HOME/.dsh-021"
        elif [ -d "$HOME/.dsh" ]; then HOME_DIR="$HOME/.dsh"
        else die "--home=existing: не нашёл дом DSH; ставьте изолированно (это режим по умолчанию)"; fi
        # store берём из самого дома: подсунуть другой нельзя, pnpm откажется
        DSH_STORE="$(home_store "$HOME_DIR")" ;;
    *) HOME_DIR="$(expand_path "$HOME_MODE")"; DSH_STORE="$(home_store "$HOME_DIR")" ;;
esac
# Оверлей: установка через патч профиля исключена. Проверяем ДО любых изменений на диске и до
# скачивания архива — человек должен увидеть инструкцию, а не сетевую ошибку.
if [ "$UNINSTALL" != "1" ] && overlay_scan "$HOME_DIR"; then
    overlay_report
    overlay_die "$HOME_DIR/profiles/$PROFILE_NAME/cordis.patch.yml" "$HOME_DIR/plugins/verme-gate"
fi

case "$HOME_DIR" in *$'\n'*|*$'\r'*) die "invalid home path" ;; esac
if [ "$HOME_MODE" = isolated ]; then assert_managed_path "$HOME_DIR"; fi
mkdir -p "$HOME_DIR"
HOME_DIR="$(cd "$HOME_DIR" && pwd -P)"
PROFILE_DIR="$HOME_DIR/profiles/$PROFILE_NAME"
case "$ROOT/" in "$PROFILE_DIR/"*) die "root внутри target-profile запрещён" ;; esac
PROFILE_PKG="$PROFILE_DIR/package.json"
[ ! -L "$HOME_DIR/profiles" ] && [ ! -L "$PROFILE_DIR" ] || die "symlink target profile"
acquire_lock "$HOME_DIR/.verme-gate-$PROFILE_NAME.lock" profile
PROFILE_LOCK="$HOME_DIR/.verme-gate-$PROFILE_NAME.lock"
# Recover before reading PREV_VER: an interrupted candidate is not a baseline.
if [ -d "$ROOT/.installer-transaction" ]; then
    [ "$DRY_RUN" = 0 ] || die "нужен recovery незавершённой transaction (не dry-run)"
    if [ "$(< "$ROOT/.installer-transaction/home")" != "$HOME_DIR" ] || [ "$(< "$ROOT/.installer-transaction/profile-name")" != "$PROFILE_NAME" ]; then
        die "recovery требует прежний --home/--profile; journal: $ROOT/.installer-transaction"
    fi
    TXN="$ROOT/.installer-transaction"
    recover_children
    transaction_restore || die "recovery failed: $TXN"
    rm -rf "$TXN"
fi
TXN="$ROOT/.installer-transaction"
for name in node pnpm dsh; do
    assert_managed_path "$TOOLS/$name"
    if [ -L "$TOOLS/$name/current" ]; then
        target="$(cd "$TOOLS/$name/current" && pwd -P)" || die "broken runtime current: $name"
        case "$target" in "$TOOLS/$name"/*) ;; *) die "runtime current вне root: $name" ;; esac
    elif [ -e "$TOOLS/$name/current" ]; then die "runtime current не symlink: $name"; fi
done
select_manifest
for name in node pnpm dsh; do assert_managed_path "$TOOLS/$name/$(mf_get "$name.version")"; done
for path in "$CACHE/npm" "$ROOT/store" "$BIN/dsh" "$BIN/verme-gate" "$BIN/pnpm"; do assert_managed_path "$path"; done
for name in download plugin plugin-remove plugin-readd updater updater-remove npm-pnpm npm-dsh verify node-extract uninstall-check snapshot; do assert_managed_path "$LOGS/$name.log"; done

# Чужой дом: у человека уже стоит свой DSH — плагин должен лечь в него, ничего не сломав.
# Проверяем ровно то, на чём pnpm/dsh спотыкаются (журнал: V-D10, V-D15).
if [ "$HOME_MODE" != "isolated" ]; then
    MODS="$HOME_DIR/profiles/$PROFILE_NAME/node_modules/.modules.yaml"
    if [ -f "$MODS" ]; then
        THEIR_PNPM="$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' "$MODS" 2>/dev/null | head -1)"
        OUR_PNPM="$(mf_get pnpm.version)"
        if [ -n "$THEIR_PNPM" ] && [ "${THEIR_PNPM%%.*}" != "${OUR_PNPM%%.*}" ]; then
            die "дом $HOME_DIR поставлен pnpm $THEIR_PNPM, а установщик везёт pnpm $OUR_PNPM: pnpm не даёт менять мажор в готовом профиле. Поставьте изолированно (без аргументов) или обновите дом вашим pnpm."
        fi
        [ -n "$THEIR_PNPM" ] && note "дом $HOME_DIR: профиль $PROFILE_NAME поставлен pnpm $THEIR_PNPM"
    else
        if [ -f "$HOME_DIR/profiles/$PROFILE_NAME/package.json" ]; then
            note "дом $HOME_DIR: профиль $PROFILE_NAME есть, но node_modules ещё не ставился — pnpm поставит его вместе с плагином"
        else
            note "дом $HOME_DIR: профиля $PROFILE_NAME ещё нет — dsh создаст его при установке"
        fi
    fi
    note "для общего дома используйте $BIN/verme-gate: он запускает закреплённый DSH $(mf_get dsh.version), а не произвольный dsh из PATH"
fi

uninstall_absent() {
    local node
    node="$(free_node)" || die "невозможно проверить удаление: нет node"
    run_with_progress "$PROFILE_DIR" "$LOGS/uninstall-check.log" "$node" -e '
      const fs=require("fs"),path=require("path"),dir=process.argv[1];
      const names=["verme-gate","verme-updater"];
      for(const n of names) if(fs.existsSync(path.join(dir,"node_modules",n))) process.exit(1);
      const file=path.join(dir,"package.json"); if(!fs.existsSync(file)) process.exit(0);
      const p=JSON.parse(fs.readFileSync(file,"utf8"));
      const b=p.dsh&&p.dsh.profile&&p.dsh.profile.bundles||[];
      if(!Array.isArray(b)) process.exit(1);
      for(const n of names) {
        if(b.includes(n)) process.exit(1);
        for(const k of ["dependencies","devDependencies","optionalDependencies"])
          if(p[k]&&Object.prototype.hasOwnProperty.call(p[k],n)) process.exit(1);
      }
    ' "$PROFILE_DIR" >/dev/null
}
if [ "$UNINSTALL" = "1" ]; then
    step "Удаление"
    if [ "$DRY_RUN" = 1 ]; then note "dry-run: удалил бы плагин, state и launchers после проверки"; exit 0; fi
    if overlay_scan "$HOME_DIR"; then overlay_die "$HOME_DIR/profiles/$PROFILE_NAME/cordis.patch.yml" "$HOME_DIR/plugins/verme-gate"; fi
    transaction_begin
    if ! uninstall_absent; then
        [ -f "$(DSH_BIN_PATH)" ] || die "нет runtime для удаления установленного плагина"
        # Сначала апдейтер: он не должен пережить снятие gate, за которым следит.
        for name in verme-updater verme-gate; do
            run_with_progress "$PROFILE_DIR" "$LOGS/plugin.log" Dsh plugin --profile "$PROFILE_NAME" remove "$name" || die "remove $name завершился ошибкой; установка сохранена"
        done
        uninstall_absent || die "remove не удалил пакет/активацию; установка сохранена"
    fi
    rm -f "$BIN/verme-gate" "$BIN/dsh" "$STATE"
    transaction_commit
    if [ "$PURGE" = 1 ]; then
        [ "$YES" = 1 ] || die "для --purge нужен --yes"
        removed="$ROOT.removed.$RUN_ID"
        [ ! -e "$removed" ] && [ ! -L "$removed" ] || die "purge destination exists"
        # Detach atomically before deleting, so a new root cannot join an rm walk.
        release_lock "$PROFILE_LOCK"; PROFILE_LOCK=""
        mv "$ROOT" "$removed" || die "не удалось отделить root для purge"
        rm -rf "$removed"; say "каталог удалён: $ROOT"
    else say "плагин снят; удаление пакета и активации подтверждено. Инструменты: $ROOT"; fi
    exit 0
fi

step "Плагин"
PLUGIN_VER="$(mf_get plugin.version)"
PLUGIN_FILE="$(mf_get plugin.file)"
PLUGIN_SHA="$(mf_get plugin.sha256)"
note "версия в манифесте: $PLUGIN_VER; архив: $PLUGIN_FILE"
REL_DIR="$RELEASES/$PLUGIN_VER"
STABLE_TARBALL="$REL_DIR/$PLUGIN_FILE"
assert_managed_path "$STABLE_TARBALL"
# A replacement is verified in private staging; neither dry-run nor a bad candidate
# may delete a previously cached release.
cached_sha=""
[ -f "$STABLE_TARBALL" ] && cached_sha="$(sha256_of "$STABLE_TARBALL" || true)"
if [ -n "$cached_sha" ] && [ "$cached_sha" = "$(printf %s "$PLUGIN_SHA" | tr A-F a-f)" ]; then
    verify_sha "$STABLE_TARBALL" "$PLUGIN_SHA" "плагин $PLUGIN_VER"
else
    candidate="$WORK/$PLUGIN_FILE"
    if [ -f "$KIT_DIR/$PLUGIN_FILE" ]; then cp "$KIT_DIR/$PLUGIN_FILE" "$candidate"
    else download "$BASE/$PLUGIN_FILE" "$candidate"; fi
    verify_sha "$candidate" "$PLUGIN_SHA" "плагин $PLUGIN_VER"
    if [ "$DRY_RUN" = 0 ]; then
        mkdir -p "$REL_DIR"
        mv -f "$candidate" "$STABLE_TARBALL"
    else STABLE_TARBALL="$candidate"; fi
fi
note "архив проверен: $STABLE_TARBALL"

# verme-updater — второй bundle комплекта: отдельный пакет со своим cordis-патчем.
# Он ставится тем же штатным путём (dsh plugin add), кэшируется и проверяется так же.
UPDATER_VER="$(mf_get updater.version)"
UPDATER_FILE="$(mf_get updater.file)"
UPDATER_SHA="$(mf_get updater.sha256)"
note "апдейтер в манифесте: $UPDATER_VER; архив: $UPDATER_FILE"
UPDATER_REL_DIR="$RELEASES/$UPDATER_VER"
UPDATER_TARBALL="$UPDATER_REL_DIR/$UPDATER_FILE"
assert_managed_path "$UPDATER_TARBALL"
if [ -f "$UPDATER_TARBALL" ] && [ "$(sha256_of "$UPDATER_TARBALL")" = "$(printf %s "$UPDATER_SHA" | tr A-F a-f)" ]; then
    verify_sha "$UPDATER_TARBALL" "$UPDATER_SHA" "апдейтер $UPDATER_VER"
else
    updater_candidate="$WORK/$UPDATER_FILE"
    if [ -f "$KIT_DIR/$UPDATER_FILE" ]; then cp "$KIT_DIR/$UPDATER_FILE" "$updater_candidate"
    else download "$BASE/$UPDATER_FILE" "$updater_candidate"; fi
    verify_sha "$updater_candidate" "$UPDATER_SHA" "апдейтер $UPDATER_VER"
    if [ "$DRY_RUN" = 0 ]; then
        mkdir -p "$UPDATER_REL_DIR"
        mv -f "$updater_candidate" "$UPDATER_TARBALL"
    else UPDATER_TARBALL="$updater_candidate"; fi
fi
note "архив апдейтера проверен: $UPDATER_TARBALL"

if [ "$DRY_RUN" = "1" ]; then
    step "dry-run"
    note "поставил бы плагин $PLUGIN_VER и апдейтер $UPDATER_VER в дом $HOME_DIR, профиль $PROFILE_NAME"
    note "инструменты: node $(mf_get node.version), pnpm $(mf_get pnpm.version), dsh $(mf_get dsh.version)"
    say ""; say "dry-run: ничего не менял"; exit 0
fi

transaction_begin
step "Инструменты (приватные, в $ROOT)"
ensure_node
ensure_pnpm
ensure_dsh

PROFILE_PKG="$HOME_DIR/profiles/$PROFILE_NAME/package.json"

# Плагин активен только когда он перечислен в dsh.profile.bundles: пакет в node_modules
# без этой записи dsh грузит как обычную зависимость, и маршрута плагина в web-сервере нет
# (проверка активации получает 404).
bundle_listed_plugin() {
    [ -f "$PROFILE_PKG" ] || return 1
    "$TOOLS/node/current/bin/node" -e 'const p=require(process.argv[1]);const b=(p.dsh&&p.dsh.profile&&p.dsh.profile.bundles)||[];process.exit(b.indexOf(process.argv[2])>=0?0:1)' "$PROFILE_PKG" "$1" 2>/dev/null
}
bundle_listed() { bundle_listed_plugin verme-gate; }

PREV_VER=""
if [ -f "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-gate/package.json" ]; then
    PREV_VER="$("$TOOLS/node/current/bin/node" -e 'process.stdout.write(require(process.argv[1]).version)' "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-gate/package.json" 2>/dev/null || true)"
fi
# Релизы плагина имеют стабильный формат major.minor.patch; сравниваем числа, не строки.
version_compare() {
    local a b i av bv LC_ALL=C
    [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$2" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
    IFS=. read -r -a a <<< "$1"
    IFS=. read -r -a b <<< "$2"
    for i in 0 1 2; do
        av="${a[i]}"; bv="${b[i]}"
        while [ "${#av}" -gt 1 ] && [ "${av#0}" != "$av" ]; do av="${av#0}"; done
        while [ "${#bv}" -gt 1 ] && [ "${bv#0}" != "$bv" ]; do bv="${bv#0}"; done
        if [ "${#av}" -gt "${#bv}" ]; then echo 1; return; fi
        if [ "${#av}" -lt "${#bv}" ]; then echo -1; return; fi
        if [[ "$av" > "$bv" ]]; then echo 1; return; fi
        if [[ "$av" < "$bv" ]]; then echo -1; return; fi
    done
    echo 0
}
SKIP_PLUGIN=0
if [ -n "$PREV_VER" ]; then
    CMP="$(version_compare "$PREV_VER" "$PLUGIN_VER")" || die "неизвестный формат версии: $PREV_VER / $PLUGIN_VER"
    if [ "$CMP" = "1" ]; then
        note "установлена более новая версия $PREV_VER; опубликована $PLUGIN_VER — понижение запрещено"
        SKIP_PLUGIN=1
    elif [ "$CMP" = "0" ] && bundle_listed && [ "$REPAIR" = "0" ] && [ "$UPDATE" = "0" ]; then
        note "плагин $PREV_VER уже актуален — переустановка не нужна"
        SKIP_PLUGIN=1
    else
        note "плагин: $PREV_VER → $PLUGIN_VER"
    fi
fi

if [ "$SKIP_PLUGIN" = "0" ]; then
    step "Установка плагина $PLUGIN_VER (dsh plugin add)"
    if [ -n "$PREV_VER" ] && ! bundle_listed; then
        note "снимаю неактивную зависимость $PREV_VER, чтобы add записал активацию"
        run_with_progress "$PROFILE_DIR" "$LOGS/plugin-remove.log" Dsh plugin --profile "$PROFILE_NAME" remove verme-gate || die "не удалось снять неактивную зависимость"
    fi
    note "установка через pnpm; подробный лог: $LOGS/plugin.log"
    run_with_progress "$PROFILE_DIR" "$LOGS/plugin.log" Dsh plugin --profile "$PROFILE_NAME" add "$STABLE_TARBALL" || die "plugin add завершился ошибкой"
    [ -f "$PROFILE_DIR/node_modules/verme-gate/package.json" ] || die "плагин не установлен"
    [ -f "$PROFILE_DIR/node_modules/verme-gate/index.js" ] || die "плагин установлен без entrypoint"
    bundle_listed || die "плагин не активирован в dsh.profile.bundles"
    note "активация записана: verme-gate в dsh.profile.bundles"
fi
INSTALLED_VER="$("$TOOLS/node/current/bin/node" -e 'process.stdout.write(require(process.argv[1]).version)' "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-gate/package.json")"
[ "$SKIP_PLUGIN" = "1" ] || [ "$INSTALLED_VER" = "$PLUGIN_VER" ] || die "ожидалась версия $PLUGIN_VER, установлена $INSTALLED_VER; смотрите $LOGS/plugin.log"
note "в профиле: verme-gate@$INSTALLED_VER"

# Второй bundle комплекта: тот же порядок проверок, что и у gate — версия на диске,
# entrypoint, активация в dsh.profile.bundles. Падение апдейтера не откатывает gate,
# но завершает установку ошибкой: молча оставить половину комплекта нельзя.
PREV_UPDATER_VER=""
if [ -f "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-updater/package.json" ]; then
    PREV_UPDATER_VER="$("$TOOLS/node/current/bin/node" -e 'process.stdout.write(require(process.argv[1]).version)' "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-updater/package.json" 2>/dev/null || true)"
fi
SKIP_UPDATER=0
if [ -n "$PREV_UPDATER_VER" ]; then
    CMP="$(version_compare "$PREV_UPDATER_VER" "$UPDATER_VER")" || die "неизвестный формат версии апдейтера: $PREV_UPDATER_VER / $UPDATER_VER"
    if [ "$CMP" = "1" ]; then
        note "апдейтер $PREV_UPDATER_VER новее опубликованного $UPDATER_VER; понижение запрещено"
        SKIP_UPDATER=1
    elif [ "$CMP" = "0" ] && bundle_listed_plugin verme-updater && [ "$REPAIR" = "0" ] && [ "$UPDATE" = "0" ]; then
        note "апдейтер $PREV_UPDATER_VER уже актуален — переустановка не нужна"
        SKIP_UPDATER=1
    else
        note "апдейтер: $PREV_UPDATER_VER → $UPDATER_VER"
    fi
fi
if [ "$SKIP_UPDATER" = "0" ]; then
    step "Установка апдейтера $UPDATER_VER (dsh plugin add)"
    if [ -n "$PREV_UPDATER_VER" ] && ! bundle_listed_plugin verme-updater; then
        note "снимаю неактивную зависимость апдейтера $PREV_UPDATER_VER, чтобы add записал активацию"
        run_with_progress "$PROFILE_DIR" "$LOGS/updater-remove.log" Dsh plugin --profile "$PROFILE_NAME" remove verme-updater || die "не удалось снять неактивную зависимость апдейтера"
    fi
    note "установка через pnpm; подробный лог: $LOGS/updater.log"
    run_with_progress "$PROFILE_DIR" "$LOGS/updater.log" Dsh plugin --profile "$PROFILE_NAME" add "$UPDATER_TARBALL" || die "plugin add апдейтера завершился ошибкой; verme-gate@$INSTALLED_VER уже установлен — устраните причину ($LOGS/updater.log) и повторите запуск"
    [ -f "$PROFILE_DIR/node_modules/verme-updater/package.json" ] || die "апдейтер не установлен"
    [ -f "$PROFILE_DIR/node_modules/verme-updater/index.js" ] || die "апдейтер установлен без entrypoint"
    bundle_listed_plugin verme-updater || die "апдейтер не активирован в dsh.profile.bundles"
    note "активация записана: verme-updater в dsh.profile.bundles"
fi
INSTALLED_UPDATER_VER="$("$TOOLS/node/current/bin/node" -e 'process.stdout.write(require(process.argv[1]).version)' "$HOME_DIR/profiles/$PROFILE_NAME/node_modules/verme-updater/package.json" 2>/dev/null || true)"
[ "$SKIP_UPDATER" = "1" ] || [ "$INSTALLED_UPDATER_VER" = "$UPDATER_VER" ] || die "ожидалась версия апдейтера $UPDATER_VER, установлена ${INSTALLED_UPDATER_VER:-нет}; смотрите $LOGS/updater.log"
note "в профиле: verme-updater@$INSTALLED_UPDATER_VER"

activation_verdict() {
    run_with_progress "$WORK" "$WORK/verdict.log" "$TOOLS/node/current/bin/node" -e '
      const fs=require("fs"); let s;
      try { s=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); }
      catch(e) { console.error("invalid activation JSON: "+e.message); process.exit(2); }
      if(!s||typeof s!=="object"||Array.isArray(s)) { console.error("invalid activation object"); process.exit(2); }
      if(!s.dsh||s.dsh.ok!==true) { console.error("DSH compatibility unconfirmed: "+(s.dsh&&s.dsh.error||"expected ok=true")); process.exit(2); }
      if(!s.plugin||s.plugin.version!==process.argv[2]) { console.error("API plugin version mismatch"); process.exit(2); }
      if(s.phase==="ready") process.exit(0);
      if(s.phase==="failed") { console.error("activation failed"); process.exit(2); }
      process.exit(3);
    ' "$STATE_FILE" "$INSTALLED_VER" >/dev/null
}
step "Проверка активации"
VERIFY_LIMIT="${VERME_GATE_VERIFY_TIMEOUT:-25}"
[[ "$VERIFY_LIMIT" =~ ^[1-9][0-9]*$ ]] && [ "$VERIFY_LIMIT" -le 120 ] || die "invalid verification timeout"
note "временный запуск DSH; deadline API ${VERIFY_LIMIT}s; лог: $LOGS/verify.log"
choose_verify_port() {
    local port_log="$WORK/port.log"
    : > "$port_log"
    run_with_progress "$WORK" "$port_log" "$TOOLS/node/current/bin/node" -e '
      const s=require("net").createServer();
      s.on("error",e=>{console.error(e.message);process.exit(1)});
      s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()});
    ' >/dev/null || die "не могу выбрать verifier port"
    PORT="$(tr -d '\r\n' < "$port_log")"
    [[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -gt 1024 ] && [ "$PORT" != 3080 ] || die "invalid verifier port"
}
JAR="$WORK/cookies.txt"; STATE_FILE="$WORK/state.json"; TOKEN=""
# Port handoff cannot be atomic across two independent processes. Retry a bounded
# number of failed starts rather than collide on a fixed shared list of ports.
for attempt in 1 2 3; do
    choose_verify_port
    : > "$LOGS/verify.log"
    start_owned "$LOGS/verify.log" Dsh --profile "$PROFILE_NAME" --host 127.0.0.1 --port "$PORT" --no-open
    VPID=$OWNED_PID; started=$SECONDS
    while [ "$((SECONDS - started))" -lt "$VERIFY_LIMIT" ]; do
        TOKEN="$(grep -oE 'token=[A-Za-z0-9_-]+' "$LOGS/verify.log" | head -1 | cut -d= -f2 || true)"
        [ -z "$TOKEN" ] || break
        kill -0 "$VPID" 2>/dev/null || break
        sleep 0.1
    done
    [ -z "$TOKEN" ] || break
    stop_child "$VPID"
    warn "verifier start $attempt не выдал token; лог: $LOGS/verify.log"
done
if [ -z "$TOKEN" ]; then tail -8 "$LOGS/verify.log" >&2; die "DSH не выдал token"; fi
curl -fsS --noproxy '*' --connect-timeout 2 --max-time 3 -c "$JAR" -o /dev/null "http://127.0.0.1:$PORT/?token=$TOKEN" || die "verifier login failed"
READY=0; CODE=000; started=$SECONDS
while [ "$((SECONDS - started))" -lt "$VERIFY_LIMIT" ]; do
    kill -0 "$VPID" 2>/dev/null || die "DSH verifier завершился"
    CODE="$(curl -sS --noproxy '*' --connect-timeout 2 --max-time 3 --max-filesize 1048576 -b "$JAR" -w '%{http_code}' -o "$STATE_FILE" "http://127.0.0.1:$PORT/verme-gate/api/state" || echo 000)"
    if [ "$CODE" = 200 ]; then
        verdict=0; activation_verdict || verdict=$?
        case "$verdict" in
            0) READY=1; break ;;
            3) ;;
            *) tail -8 "$WORK/verdict.log" >&2; die "невалидный verdict активации" ;;
        esac
    fi
    note "$(date '+%H:%M:%S') ожидание активации: $((SECONDS - started))s; HTTP $CODE; лог: $LOGS/verify.log"
    sleep 0.5
done
[ "$READY" = 1 ] || { stop_child "$VPID"; die "плагин не активировался до deadline (HTTP $CODE)"; }
# Живой маршрут апдейтера — доказательство, что второй bundle тоже загрузился.
# Обязательно ДО stop_child: сервер живёт в дочернем процессе верификатора, после остановки
# любой запрос вернул бы HTTP 000 и провалил бы уже успешную установку.
UPDATER_CODE="$(curl -sS --noproxy '*' --connect-timeout 2 --max-time 3 --max-filesize 1048576 -b "$JAR" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/verme-updater/api/health" || echo 000)"
[ "$UPDATER_CODE" = "200" ] || { stop_child "$VPID"; die "апдейтер не отвечает на /verme-updater/api/health (HTTP $UPDATER_CODE); лог: $LOGS/verify.log"; }
note "апдейтер отвечает: /verme-updater/api/health HTTP 200"
stop_child "$VPID"
note "активация подтверждена: version=$INSTALLED_VER, phase=ready"

step "Готово"
assert_managed_path "$ROOT/tmp"
mkdir -p "$ROOT/tmp"
write_launcher() {
    local name="$1" launch="$WORK/launcher-$1"
    {
        printf '#!/usr/bin/env bash\n'
        printf 'export PATH=%q:"$PATH"\n' "$TOOLS/node/current/bin:$TOOLS/pnpm/current:$BIN"
        printf 'export DSH_HOME=%q\nexport TMPDIR=%q\nexport npm_config_cache=%q\n' "$HOME_DIR" "$ROOT/tmp" "$CACHE/npm"
        if [ -n "$DSH_STORE" ]; then printf 'export npm_config_store_dir=%q\n' "$DSH_STORE"; fi
        printf 'exec %q %q' "$TOOLS/node/current/bin/node" "$(DSH_BIN_PATH)"
        if [ "$name" = verme-gate ]; then printf ' --profile %q' "$PROFILE_NAME"; fi
        printf ' "$@"\n'
    } > "$launch"
    chmod +x "$launch"
    mv -f "$launch" "$BIN/$name"
}
write_launcher dsh
write_launcher verme-gate

cat > "$WORK/new-state" <<STATE_F
ROOT=$ROOT
HOME_DIR=$HOME_DIR
PROFILE=$PROFILE_NAME
PLUGIN=$INSTALLED_VER
UPDATER=$INSTALLED_UPDATER_VER
NODE=$(mf_get node.version)
PNPM=$(mf_get pnpm.version)
DSH=$(mf_get dsh.version)
BASE=$BASE
STATE_F
mv -f "$WORK/new-state" "$STATE"
# Publish the validated manifest only with a verified installation.
cp "$MANIFEST" "$WORK/new-manifest"
mv -f "$WORK/new-manifest" "$ROOT/manifest.txt"
transaction_commit

say ""
say "установлено:"
say "  плагин   verme-gate@$INSTALLED_VER (профиль $PROFILE_NAME)"
say "  апдейтер verme-updater@$INSTALLED_UPDATER_VER (страница /verme-updater)"
say "  дом DSH  $HOME_DIR"
say "  запуск   $BIN/verme-gate"
say "  обновить: повторите обычный запуск установщика (без --update)"
[ "$SKIP_PLUGIN" = "1" ] || say "  если DSH уже запущен — перезапустите его, чтобы загрузить новую версию"
say "  снять    $0 --root=\"$ROOT\" --uninstall"
