#!/bin/sh
# Homedroid's helper for the media automation apps: Prowlarr, Radarr, Sonarr and Seerr.
# Written into Alpine by Homedroid on every start; edits are overwritten.
#
#   media-stack install <app>   download the pinned build and write its first settings
#   media-stack run <app>       start the app and connect it to the others
#   media-stack link            connect everything that is installed and running (safe to repeat)
#   media-stack seerr-link      wait for Seerr's first-run setup, then add Radarr and Sonarr to it
#   media-stack libraries       add the Movies and Shows libraries to Jellyfin
#   media-stack tag             tag Prowlarr's new indexers for the Cloudflare solver (also runs every 15 s inside Prowlarr)
#   media-stack keys            show the API keys
#   media-stack recover [app]   safely unlock a locked-out install (no user yet) on 127.0.0.1
#
# Connections made, each only once and only if missing, so changes made in the apps are kept:
#   Radarr, Sonarr  -> qBittorrent and/or aria2 (download clients), /media/Movies or /media/Shows (root folder)
#   Prowlarr        -> Radarr and Sonarr (indexer sync), qBittorrent and/or aria2 (download clients)
#   Prowlarr        -> Cloudflare solver (a FlareSolverr indexer proxy; its indexers get the "flaresolverr" tag, once each)
#   Seerr           -> Radarr and Sonarr (requests), after its setup wizard
#   Jellyfin        -> "Movies" and "Shows" libraries on the same folders
set -u

# MEDIA_STACK_ROOT puts the files somewhere else, for the tests (tests/media-stack.test.cjs).
R=${MEDIA_STACK_ROOT:-}
MEDIA=/media
QBT=http://127.0.0.1:8081
ARIA2=http://127.0.0.1:6800
FLARE=http://127.0.0.1:8191

port() { case $1 in prowlarr) echo 9696 ;; radarr) echo 7878 ;; sonarr) echo 8989 ;; esac; }
api() { case $1 in prowlarr) echo v1 ;; *) echo v3 ;; esac; }
title() { case $1 in prowlarr) echo Prowlarr ;; radarr) echo Radarr ;; sonarr) echo Sonarr ;; esac; }
key() { sed -n 's:.*<ApiKey>\(.*\)</ApiKey>.*:\1:p' "$R/var/lib/$1/config.xml" 2>/dev/null; }
installed() { [ -f "$R/opt/$(title "$1")/$(title "$1").dll" ] && [ -s "$R/var/lib/$1/config.xml" ]; }
log() { echo "media-stack: $*"; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
lan_marker() { echo "$R/var/lib/$1/.homedroid-lan-after-auth"; }
app_db() { echo "$R/var/lib/$1/$1.db"; }

is_loopback() {
  case $(lower "$1") in
    127.0.0.1|localhost|::1|'[::1]') return 0 ;;
    *) return 1 ;;
  esac
}

xml_get() { # file tag
  [ -s "$1" ] || return 0
  awk -v tag="$2" '
    { buf = (NR == 1 ? $0 : buf "\n" $0) }
    END {
      open_t = "<" tag ">"; close_t = "</" tag ">"
      s = buf; clean = ""
      while (length(s) > 0) {
        b = index(s, "<!--")
        if (b == 0) { clean = clean s; break }
        clean = clean substr(s, 1, b - 1)
        rest = substr(s, b + 4)
        e = index(rest, "-->")
        if (e == 0) break
        s = substr(rest, e + 3)
      }
      i = index(clean, open_t)
      if (i > 0) {
        rest = substr(clean, i + length(open_t))
        j = index(rest, close_t)
        if (j > 0) {
          val = substr(rest, 1, j - 1)
          while (length(val) > 0 && index(" \t\r\n", substr(val, 1, 1)) > 0) val = substr(val, 2)
          while (length(val) > 0 && index(" \t\r\n", substr(val, length(val), 1)) > 0) val = substr(val, 1, length(val) - 1)
          if (val != "") print val
        }
      }
    }
  ' "$1"
}

xml_count() { # file tag -> prints count of non-comment tags
  if [ ! -s "$1" ]; then echo 0; return 0; fi
  awk -v tag="$2" '
    { buf = (NR == 1 ? $0 : buf "\n" $0) }
    END {
      s = buf; clean = ""
      while (length(s) > 0) {
        b = index(s, "<!--")
        if (b == 0) { clean = clean s; break }
        clean = clean substr(s, 1, b - 1)
        rest = substr(s, b + 4)
        e = index(rest, "-->")
        if (e == 0) break
        s = substr(rest, e + 3)
      }
      cnt = 0; pos = 1; needle = "<" tag; nlen = length(needle)
      while (1) {
        off = index(substr(clean, pos), needle)
        if (off == 0) break
        p = pos + off - 1
        c = substr(clean, p + nlen, 1)
        if (c == ">" || c == "/" || c == " " || c == "\t" || c == "\r" || c == "\n") cnt++
        pos = p + nlen
      }
      print cnt
    }
  ' "$1"
}

xml_has() { [ "$(xml_count "$1" "$2")" -gt 0 ]; }

xml_set() { # file tag value
  xs_file=$1 xs_tag=$2 xs_val=$3
  [ -s "$xs_file" ] || return 1
  case $xs_val in *['<>']* ) return 1 ;; esac
  xs_oldkey=$(xml_get "$xs_file" ApiKey)
  (
    umask 077
    awk -v tag="$xs_tag" -v val="$xs_val" '
      { buf = (NR == 1 ? $0 : buf "\n" $0) }
      END {
        open_t = "<" tag ">"; close_t = "</" tag ">"
        needle = "<" tag; nlen = length(needle)
        out = ""; s = buf; done = 0; saw_end = 0; bad = 0
        while (length(s) > 0) {
          lt = index(s, "<")
          if (lt == 0) { out = out s; break }
          if (lt > 1) { out = out substr(s, 1, lt - 1); s = substr(s, lt) }
          if (substr(s, 1, 4) == "<!--") {
            ce = index(substr(s, 5), "-->")
            if (ce == 0) { out = out s; s = ""; break }
            out = out substr(s, 1, ce + 6)
            s = substr(s, ce + 7)
            continue
          }
          if (substr(s, 1, nlen) == needle) {
            c = substr(s, nlen + 1, 1)
            if (c == ">" || c == "/" || c == " " || c == "\t" || c == "\r" || c == "\n") {
              rem = substr(s, nlen + 1)
              gt = index(rem, ">")
              if (gt == 0) { bad = 1; break }
              if (gt > 1 && substr(rem, gt - 1, 1) == "/") {
                if (!done) { out = out open_t val close_t; done = 1 }
                s = substr(rem, gt + 1)
                continue
              }
              ce = index(substr(rem, gt + 1), close_t)
              if (ce == 0) { bad = 1; break }
              if (!done) { out = out open_t val close_t; done = 1 }
              s = substr(rem, gt + ce + length(close_t))
              continue
            }
          }
          if (!saw_end && substr(s, 1, 9) == "</Config>") {
            saw_end = 1
            if (!done) {
              out = out "  " open_t val close_t "\n"
              done = 1
            }
            out = out "</Config>"
            s = substr(s, 10)
            continue
          }
          out = out "<"
          s = substr(s, 2)
        }
        if (bad || !saw_end || !done) exit 1
        printf "%s\n", out
      }
    ' "$xs_file" > "$xs_file.new"
  ) || { rm -f "$xs_file.new"; return 1; }
  if [ ! -s "$xs_file.new" ] || ! grep -q '</Config>' "$xs_file.new"; then
    rm -f "$xs_file.new"
    return 1
  fi
  if [ -n "$xs_oldkey" ] && [ "$(xml_get "$xs_file.new" ApiKey)" != "$xs_oldkey" ]; then
    rm -f "$xs_file.new"
    return 1
  fi
  mv "$xs_file.new" "$xs_file"
}

save_lan_target() { # app bind
  slt_b=${2:-*}
  [ -n "$slt_b" ] || slt_b='*'
  is_loopback "$slt_b" && return 0
  slt_m=$(lan_marker "$1")
  [ -e "$slt_m" ] && return 0
  ( umask 077; printf '%s\n' "$slt_b" > "$slt_m.new" ) && mv "$slt_m.new" "$slt_m"
}

read_lan_target() { # app
  rlt_t=$(head -n 1 "$(lan_marker "$1")" 2>/dev/null | tr -d '\r\n')
  case $rlt_t in
    ''|*['<>']*) echo '*' ;;
    *) printf '%s\n' "$rlt_t" ;;
  esac
}

db_user_count() { # app -> prints count, or returns 1 if unsafe/unknown
  du_app=$1
  du_cfg="$R/var/lib/$du_app/config.xml"
  [ -z "$(xml_get "$du_cfg" PostgresHost)" ] || return 1
  [ -z "$(xml_get "$du_cfg" PostgresMainDbConnectionString)" ] || return 1
  [ -z "$(xml_get "$du_cfg" PostgresLogDbConnectionString)" ] || return 1
  du_db=$(app_db "$du_app")
  if [ ! -e "$du_db" ]; then
    [ -e "$R/var/lib/$du_app/nzbdrone.db" ] && return 1
    echo 0
    return 0
  fi
  [ -s "$du_db-wal" ] && return 1
  command -v sqlite3 >/dev/null 2>&1 || return 1
  du_ht=$(sqlite3 -readonly "$du_db" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='Users';" 2>/dev/null) || return 1
  case $du_ht in
    0) echo 0; return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  du_uc=$(sqlite3 -readonly "$du_db" "SELECT count(*) FROM Users;" 2>/dev/null) || return 1
  case $du_uc in
    ''|*[!0-9]*) return 1 ;;
    *) echo "$du_uc"; return 0 ;;
  esac
}

# Caller must hold .media-stack.lock. Always writes and verifies BindAddress=127.0.0.1
# before changing AuthenticationMethod so config.xml never exposes setup on the LAN.
apply_lockout_recovery() { # app [observed-bind]
  al_app=$1
  al_cfg="$R/var/lib/$al_app/config.xml"
  [ -s "$al_cfg" ] || return 1
  al_bind=$(xml_get "$al_cfg" BindAddress)
  [ -n "$al_bind" ] || al_bind=${2:-*}
  [ -n "$al_bind" ] || al_bind='*'
  save_lan_target "$al_app" "$al_bind" || return 1
  xml_set "$al_cfg" BindAddress 127.0.0.1 || return 1
  [ "$(xml_get "$al_cfg" BindAddress)" = 127.0.0.1 ] || return 1
  [ "$(xml_count "$al_cfg" BindAddress)" = 1 ] || return 1
  xml_set "$al_cfg" AuthenticationMethod None || return 1
  if xml_has "$al_cfg" AuthenticationEnabled; then
    xml_set "$al_cfg" AuthenticationEnabled False || return 1
  fi
}

recover_offline_locked() { # app -> 0 recovered, 1 error, 2 skipped
  ro_app=$1
  ro_cfg="$R/var/lib/$ro_app/config.xml"
  [ -s "$ro_cfg" ] || return 2
  ro_am=$(lower "$(xml_get "$ro_cfg" AuthenticationMethod)")
  ro_ae=$(lower "$(xml_get "$ro_cfg" AuthenticationEnabled)")
  case "$ro_am/$ro_ae" in
    forms/*|basic/*|*/true) ;;
    *) return 2 ;;
  esac
  ro_cnt=$(db_user_count "$ro_app") || return 2
  [ "$ro_cnt" = 0 ] || return 2
  apply_lockout_recovery "$ro_app" || return 1
  log "$(title "$ro_app") was locked out with no account; reset to local-only setup on 127.0.0.1"
  return 0
}

recover_offline() { # app -> 0 recovered, 1 error, 2 skipped
  mkdir -p "$R/var/lib"
  ( flock 9 && recover_offline_locked "$1" ) 9>"$R/var/lib/.media-stack.lock"
}

lockdown_unconfigured_locked() { # app
  lu_app=$1
  lu_cfg="$R/var/lib/$lu_app/config.xml"
  [ -s "$lu_cfg" ] || return 0
  lu_ae=$(lower "$(xml_get "$lu_cfg" AuthenticationEnabled)")
  [ "$lu_ae" = true ] && return 0
  lu_am=$(lower "$(xml_get "$lu_cfg" AuthenticationMethod)")
  case $lu_am in
    ''|none) ;;
    *) return 0 ;;
  esac
  lu_bind=$(xml_get "$lu_cfg" BindAddress)
  [ -n "$lu_bind" ] || lu_bind='*'
  is_loopback "$lu_bind" && return 0
  save_lan_target "$lu_app" "$lu_bind" || return 1
  xml_set "$lu_cfg" BindAddress 127.0.0.1 || return 1
  log "$(title "$lu_app") has no authentication yet; keeping it on 127.0.0.1 until login is set"
}

lockdown_unconfigured() { # app
  mkdir -p "$R/var/lib"
  ( flock 9 && lockdown_unconfigured_locked "$1" ) 9>"$R/var/lib/.media-stack.lock"
}

recover_online() { # app -> 0 recovered, 1 transient/error, 2 not locked out
  ron_app=$1
  ron_host=$(call "$ron_app" GET /config/host 2>/dev/null) || return 1
  printf '%s' "$ron_host" | jq -e 'type == "object" and (.authenticationMethod | type == "string") and (.username | type == "string") and (.password | type == "string")' >/dev/null 2>&1 || return 1
  ron_am=$(lower "$(printf '%s' "$ron_host" | jq -r '.authenticationMethod')")
  ron_u=$(printf '%s' "$ron_host" | jq -r '.username')
  ron_p=$(printf '%s' "$ron_host" | jq -r '.password')
  ron_b=$(printf '%s' "$ron_host" | jq -r '.bindAddress // "*"')
  case $ron_am in
    forms|basic) ;;
    *) return 2 ;;
  esac
  [ -z "$ron_u" ] && [ -z "$ron_p" ] || return 2
  mkdir -p "$R/var/lib"
  ( flock 9 && apply_lockout_recovery "$ron_app" "$ron_b" ) 9>"$R/var/lib/.media-stack.lock" || return 1
  if call "$ron_app" POST /system/restart >/dev/null 2>&1; then
    log "$(title "$ron_app") was locked out with no account; unlocked on 127.0.0.1 and restarting"
    echo "Homedroid media stack: recovered $(title "$ron_app") on this phone (http://127.0.0.1:$(port "$ron_app")) — click Set up login here or open it on this phone to set your username and password."
    return 0
  fi
  log "$(title "$ron_app") was unlocked on disk (127.0.0.1), but automatic restart failed; restart the service"
  echo "Homedroid media stack: $(title "$ron_app") needs a service restart to finish recovery."
  return 1
}

promote_bind_locked() { # app -> 10 staged, 11 external, 0 skipped/done, 2 wait, 1 error
  pbl_app=$1
  pbl_cfg="$R/var/lib/$pbl_app/config.xml"
  pbl_m=$(lan_marker "$pbl_app")
  [ -e "$pbl_m" ] || return 0
  pbl_am=$(lower "$(xml_get "$pbl_cfg" AuthenticationMethod)")
  case $pbl_am in
    external)
      rm -f "$pbl_m"
      return 11
      ;;
    forms|basic|oidc) ;;
    *) return 2 ;;
  esac
  pbl_cur=$(xml_get "$pbl_cfg" BindAddress)
  pbl_target=$(read_lan_target "$pbl_app")
  if [ "$pbl_cur" = 127.0.0.1 ] && ! is_loopback "$pbl_target"; then
    xml_set "$pbl_cfg" BindAddress "$pbl_target" || return 1
    return 10
  fi
  rm -f "$pbl_m"
  return 0
}

promote_bind_once() { # app -> 0 done, 1 error, 2 keep waiting
  pb_app=$1
  pb_m=$(lan_marker "$pb_app")
  [ -e "$pb_m" ] || return 0
  pb_cfg="$R/var/lib/$pb_app/config.xml"
  pb_host=$(call "$pb_app" GET /config/host 2>/dev/null) || return 1
  printf '%s' "$pb_host" | jq -e 'type == "object" and (.authenticationMethod | type == "string") and (.username | type == "string") and (.password | type == "string")' >/dev/null 2>&1 || return 1
  pb_am=$(lower "$(printf '%s' "$pb_host" | jq -r '.authenticationMethod')")
  pb_u=$(printf '%s' "$pb_host" | jq -r '.username')
  pb_p=$(printf '%s' "$pb_host" | jq -r '.password')
  pb_xml_am=$(lower "$(xml_get "$pb_cfg" AuthenticationMethod)")
  pb_xml_bind=$(xml_get "$pb_cfg" BindAddress)
  case $pb_am in
    ''|none)
      if [ -z "$pb_xml_bind" ] || ! is_loopback "$pb_xml_bind"; then
        lockdown_unconfigured "$pb_app" || true
        call "$pb_app" POST /system/restart >/dev/null 2>&1 || true
      fi
      return 2
      ;;
  esac
  case $pb_xml_am in
    ''|none) return 2 ;;
  esac
  case $pb_am in
    external)
      rm -f "$pb_m"
      log "$(title "$pb_app") uses External auth; keeping BindAddress on 127.0.0.1"
      echo "Homedroid media stack: $(title "$pb_app") uses External auth, so it stays on 127.0.0.1 instead of opening to the network. Homedroid connects it to the other media apps for you."
      return 0
      ;;
    forms|basic)
      [ -n "$pb_u" ] && [ -n "$pb_p" ] || return 2
      ;;
    oidc) ;;
    *) return 2 ;;
  esac
  pb_delay=${MEDIA_STACK_RESTART_DELAY:-1}
  [ "$pb_delay" = 0 ] || sleep "$pb_delay"
  mkdir -p "$R/var/lib"
  ( flock 9 && promote_bind_locked "$pb_app" ) 9>"$R/var/lib/.media-stack.lock"
  pb_rc=$?
  case $pb_rc in
    10)
      pb_target=$(read_lan_target "$pb_app")
      if call "$pb_app" POST /system/restart >/dev/null 2>&1; then
        rm -f "$pb_m"
        log "$(title "$pb_app") login is configured; switching bind address to $pb_target and restarting"
        echo "Homedroid media stack: $(title "$pb_app") login is set and now reachable on your network. Homedroid connects it to the other media apps for you."
        return 0
      fi
      ( flock 9 && xml_set "$pb_cfg" BindAddress 127.0.0.1 ) 9>"$R/var/lib/.media-stack.lock" || true
      return 1
      ;;
    11)
      log "$(title "$pb_app") uses External auth; keeping BindAddress on 127.0.0.1"
      echo "Homedroid media stack: $(title "$pb_app") uses External auth, so it stays on 127.0.0.1 instead of opening to the network. Homedroid connects it to the other media apps for you."
      return 0
      ;;
    0) return 0 ;;
    2) return 2 ;;
    *) return 1 ;;
  esac
}

auth_guard() { # app
  ag_app=$1
  ag_poll=${MEDIA_STACK_AUTH_POLL:-3}
  ag_rwait=${MEDIA_STACK_RESTART_WAIT:-3}
  wait_up "$ag_app" || return 0
  ag_tries=0
  while [ "$ag_tries" -lt 3 ]; do
    recover_online "$ag_app"
    ag_rc=$?
    case $ag_rc in
      0)
        [ "$ag_rwait" = 0 ] || sleep "$ag_rwait"
        wait_up "$ag_app" || return 0
        ag_xml_am=$(lower "$(xml_get "$R/var/lib/$ag_app/config.xml" AuthenticationMethod)")
        ag_xml_bind=$(xml_get "$R/var/lib/$ag_app/config.xml" BindAddress)
        if [ "$ag_xml_am" != none ] || [ "$ag_xml_bind" != 127.0.0.1 ]; then
          if recover_online "$ag_app"; then
            [ "$ag_rwait" = 0 ] || sleep "$ag_rwait"
            wait_up "$ag_app" || return 0
          fi
        fi
        break
        ;;
      2) break ;;
      *)
        ag_tries=$((ag_tries + 1))
        [ "$ag_poll" = 0 ] || sleep "$ag_poll"
        ;;
    esac
  done
  ag_host=$(call "$ag_app" GET /config/host 2>/dev/null) || ag_host=
  if [ -n "$ag_host" ] && printf '%s' "$ag_host" | jq -e 'type == "object" and (.authenticationMethod | type == "string")' >/dev/null 2>&1; then
    ag_am=$(lower "$(printf '%s' "$ag_host" | jq -r '.authenticationMethod')")
    ag_b=$(printf '%s' "$ag_host" | jq -r '.bindAddress // "*"')
    case $ag_am in
      ''|none)
        if ! is_loopback "$ag_b"; then
          lockdown_unconfigured "$ag_app" || true
          call "$ag_app" POST /system/restart >/dev/null 2>&1 || true
          [ "$ag_rwait" = 0 ] || sleep "$ag_rwait"
          wait_up "$ag_app" || return 0
        fi
        ;;
    esac
  fi
  while [ -e "$(lan_marker "$ag_app")" ]; do
    promote_bind_once "$ag_app" && break
    [ "$ag_poll" = 0 ] || sleep "$ag_poll"
  done
}

recover_one() { # app
  r1_app=$1
  if up "$r1_app"; then
    recover_online "$r1_app"
    r1_rc=$?
    if [ "$r1_rc" -eq 0 ]; then
      return 0
    elif [ "$r1_rc" -eq 2 ]; then
      log "$(title "$r1_app") needs no recovery"
      return 0
    else
      echo "Could not check $(title "$r1_app") for recovery" >&2
      return 1
    fi
  fi
  recover_offline "$r1_app"
  r1_rc=$?
  if [ "$r1_rc" -eq 0 ]; then
    return 0
  elif [ "$r1_rc" -eq 2 ]; then
    log "$(title "$r1_app") was left unchanged"
    return 0
  else
    echo "Could not recover $(title "$r1_app")" >&2
    return 1
  fi
}

recover_cmd() { # [app]
  if [ $# -ge 1 ] && [ -n "$1" ]; then
    case $1 in
      prowlarr|radarr|sonarr) ;;
      *) echo "Usage: media-stack recover [prowlarr|radarr|sonarr]" >&2; exit 2 ;;
    esac
    installed "$1" || { echo "$(title "$1") is not installed"; exit 1; }
    recover_one "$1"
    return $?
  fi
  rc_any=0
  for rc_a in prowlarr radarr sonarr; do
    if installed "$rc_a"; then
      recover_one "$rc_a" || rc_any=1
    fi
  done
  return "$rc_any"
}

# Pinned upstream builds for musl (Alpine), checked against their SHA-256. Sonarr is version 5,
# Sonarr's test release: version 4 is built on .NET 6, which can't start inside Android's app
# sandbox ("Failed to create CoreCLR"), and running it on a newer .NET breaks its queue.
build() { # app arch -> "url sha256", empty if there is no build for this CPU
  case $1/$2 in
  prowlarr/aarch64) v=3.1.0.5799; echo "https://github.com/Prowlarr/Prowlarr/releases/download/v$v/Prowlarr.master.$v.linux-musl-core-arm64.tar.gz 39b4c106ea0540204954f1f61570635b17c151009de679ef76a4ee1e718d3aec" ;;
  prowlarr/armv7)   v=3.1.0.5799; echo "https://github.com/Prowlarr/Prowlarr/releases/download/v$v/Prowlarr.master.$v.linux-musl-core-arm.tar.gz be4525546a968188319b89c841a0f2ca26b304905d603aa41d6553e761de925a" ;;
  prowlarr/x86_64)  v=3.1.0.5799; echo "https://github.com/Prowlarr/Prowlarr/releases/download/v$v/Prowlarr.master.$v.linux-musl-core-x64.tar.gz 7d00d1949deed6394d2aef6cb7f9e8f4a8fd4e78012b88a773e82917fd62387f" ;;
  radarr/aarch64)   v=7.0.3.10918; echo "https://github.com/Radarr/Radarr/releases/download/v$v/Radarr.master.$v.linux-musl-core-arm64.tar.gz 26eabc13de4b6179bbe0831992799e4d868ef3eb5f9503ea070fb5845054fdff" ;;
  radarr/armv7)     v=7.0.3.10918; echo "https://github.com/Radarr/Radarr/releases/download/v$v/Radarr.master.$v.linux-musl-core-arm.tar.gz ca236581cc39a8ce7da8342a57ac52ed7bd6982e845fbc3db4f35c0ca09fb14e" ;;
  radarr/x86_64)    v=7.0.3.10918; echo "https://github.com/Radarr/Radarr/releases/download/v$v/Radarr.master.$v.linux-musl-core-x64.tar.gz 14a1dc7737dd57955f1136a3fc90e0735f48c5eda7823ecb59eb00b5a9f8ecc7" ;;
  sonarr/aarch64)   v=5.0.0.3041; echo "https://github.com/Sonarr/Sonarr/releases/download/v$v/Sonarr.develop.$v.linux-musl-arm64.tar.gz 04ee911be5bcc6cc4538d8e063fbcaa8789509a41301e59365d5b36436ff1e73" ;;
  sonarr/x86_64)    v=5.0.0.3041; echo "https://github.com/Sonarr/Sonarr/releases/download/v$v/Sonarr.develop.$v.linux-musl-x64.tar.gz b408c83f3aa33c8616fe0ac9c479ac6036b6928d54d381c19cf4fd57158834d3" ;;
  esac
}

install_app() {
  app=$1 name=$(title "$1")
  set -- $(build "$app" "$(apk --print-arch)")
  [ $# -eq 2 ] || { echo "$name has no build for this phone's CPU"; exit 1; }
  url=$1 sum=$2
  apk add --no-cache icu-libs sqlite-libs sqlite ca-certificates curl jq >/dev/null || { echo "Installing $name's libraries failed"; exit 1; }
  if [ "$(cat "$R/opt/$name/.homedroid-build" 2>/dev/null)" != "$sum" ]; then
    log "downloading $name…"
    # Everything is prepared beside the installed copy, which is only replaced once the new one
    # is complete; the build marker is written last.
    tmp=$R/opt/.$app-new
    fail() { echo "$1"; rm -rf "$tmp"; exit 1; }
    rm -rf "$tmp"; mkdir -p "$tmp" || fail "Can't write to /opt"
    wget -q -O "$tmp/app.tgz" "$url" || fail "Download failed: $url"
    echo "$sum  $tmp/app.tgz" | sha256sum -c - >/dev/null || fail "Checksum mismatch for $url"
    tar xzf "$tmp/app.tgz" -C "$tmp" || fail "Unpacking $name failed (is the phone out of space?)"
    rm -f "$tmp/app.tgz"
    [ -f "$tmp/$name/$name.dll" ] || fail "$name's download is incomplete"
    rm -rf "$R/opt/$name.old"
    if [ -e "$R/opt/$name" ]; then mv "$R/opt/$name" "$R/opt/$name.old" || fail "Can't replace $name"; fi
    if ! mv "$tmp/$name" "$R/opt/$name"; then
      [ -e "$R/opt/$name.old" ] && mv "$R/opt/$name.old" "$R/opt/$name"
      fail "Can't replace $name"
    fi
    printf '%s' "$sum" > "$R/opt/$name/.homedroid-build"
    rm -rf "$tmp" "$R/opt/$name.old"
  fi
  mkdir -p "$R/var/lib/$app"
  # First settings only on first install, so the user's own are kept. Start on 127.0.0.1 with
  # AuthenticationMethod=None so first-run credential setup is local-only; once configured,
  # run_app promotes BindAddress back to *. Updates come with Homedroid.
  if [ ! -s "$R/var/lib/$app/config.xml" ]; then
    # It holds the API key: readable by its owner only, and in place only once complete.
    ( umask 077; cat > "$R/var/lib/$app/config.xml.new" ) <<XML
<Config>
  <BindAddress>127.0.0.1</BindAddress>
  <Port>$(port "$app")</Port>
  <SslPort>$(($(port "$app") + 1000))</SslPort>
  <EnableSsl>False</EnableSsl>
  <UrlBase></UrlBase>
  <ApiKey>$(tr -dc a-f0-9 < /dev/urandom 2>/dev/null | head -c 32)</ApiKey>
  <AuthenticationMethod>None</AuthenticationMethod>
  <AuthenticationRequired>Enabled</AuthenticationRequired>
  <LaunchBrowser>False</LaunchBrowser>
  <UpdateMechanism>External</UpdateMechanism>
  <UpdateMechanismMessage>Updated with Homedroid: Apps, then Update.</UpdateMechanismMessage>
  <AnalyticsEnabled>False</AnalyticsEnabled>
  <LogLevel>info</LogLevel>
</Config>
XML
    save_lan_target "$app" '*' || { echo "Can't save $name's network target"; exit 1; }
    if ! mv "$R/var/lib/$app/config.xml.new" "$R/var/lib/$app/config.xml"; then
      rm -f "$(lan_marker "$app")" "$R/var/lib/$app/config.xml.new"
      echo "Can't write $name's settings"
      exit 1
    fi
  else
    recover_offline "$app" || true
    lockdown_unconfigured "$app" || true
  fi
  case $app in
  radarr) mkdir -p "$R$MEDIA/Movies" "$R$MEDIA/Downloads" ;;
  sonarr) mkdir -p "$R$MEDIA/Shows" "$R$MEDIA/Downloads" ;;
  esac
  jellyfin_libraries
}

# Jellyfin libraries for the folders Radarr and Sonarr fill. Each is added once, so a user who
# removes one in Jellyfin keeps it removed. Jellyfin reads them on its next start.
jellyfin_libraries() {
  [ -x "$R/usr/bin/jellyfin" ] || return 0
  for lib in Movies:movies:radarr Shows:tvshows:sonarr; do
    lname=${lib%%:*} rest=${lib#*:}; ltype=${rest%%:*} lapp=${rest#*:}
    installed "$lapp" || continue
    mark=$R/var/lib/jellyfin/.library-$lname
    [ -e "$mark" ] && continue
    dir=$R/var/lib/jellyfin/root/default/$lname
    # A library the user already has under this name is left as it is.
    if [ ! -e "$dir" ]; then
      new=$R/var/lib/jellyfin/root/default/.$lname.new
      rm -rf "$new"
      mkdir -p "$new" "$R$MEDIA/$lname" &&
      printf '%s' "$MEDIA/$lname" > "$new/$lname.mblink" &&
      : > "$new/$ltype.collection" &&
      cat > "$new/options.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<LibraryOptions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Enabled>true</Enabled>
  <EnableRealtimeMonitor>true</EnableRealtimeMonitor>
  <EnableChapterImageExtraction>false</EnableChapterImageExtraction>
  <ExtractChapterImagesDuringLibraryScan>false</ExtractChapterImagesDuringLibraryScan>
  <EnableTrickplayImageExtraction>false</EnableTrickplayImageExtraction>
  <ExtractTrickplayImagesDuringLibraryScan>false</ExtractTrickplayImagesDuringLibraryScan>
  <PathInfos>
    <MediaPathInfo>
      <Path>$MEDIA/$lname</Path>
    </MediaPathInfo>
  </PathInfos>
  <EnableAutomaticSeriesGrouping>true</EnableAutomaticSeriesGrouping>
  <SeasonZeroDisplayName>Specials</SeasonZeroDisplayName>
  <AutomaticRefreshIntervalDays>0</AutomaticRefreshIntervalDays>
</LibraryOptions>
XML
      if [ -s "$new/options.xml" ] && [ -s "$new/$lname.mblink" ] && mv "$new" "$dir"; then :; else
        rm -rf "$new"; continue
      fi
    fi
    touch "$mark"
  done
}

# --- HTTP helpers --------------------------------------------------------------------------
url_base() {
  ub_val=$(xml_get "$R/var/lib/$1/config.xml" UrlBase)
  while :; do case $ub_val in /*) ub_val=${ub_val#/} ;; *) break ;; esac; done
  while :; do case $ub_val in */) ub_val=${ub_val%/} ;; *) break ;; esac; done
  if [ -n "$ub_val" ]; then printf '/%s' "$ub_val"; fi
  return 0
}
call() { # app method path [json]
  url="http://127.0.0.1:$(port "$1")$(url_base "$1")/api/$(api "$1")$3"
  if [ $# -ge 4 ]; then
    curl -fsS -m 30 -X "$2" -H "X-Api-Key: $(key "$1")" -H 'Content-Type: application/json' --data-binary "$4" "$url"
  else
    curl -fsS -m 30 -X "$2" -H "X-Api-Key: $(key "$1")" "$url"
  fi
}
up() { installed "$1" && call "$1" GET /system/status >/dev/null 2>&1; }
wait_up() { i=0; until up "$1"; do i=$((i + 1)); [ $i -gt 120 ] && return 1; sleep 5; done; }
flare_up() { curl -fsS -m 5 -o /dev/null "$FLARE/health" 2>/dev/null; } # the Cloudflare solver module, inside the app
qbt_up() { [ -x "$R/usr/bin/qbittorrent-nox" ] && curl -fsS -m 5 -o /dev/null "$QBT/api/v2/app/version" 2>/dev/null; }
aria2_secret() { sed -n 's/^rpc-secret=//p' "$R/var/lib/aria2/aria2.conf" 2>/dev/null; }
aria2_up() {
  [ -x "$R/usr/bin/aria2c" ] || return 1
  jq -nc --arg t "token:$(aria2_secret)" '{jsonrpc: "2.0", id: "media-stack", method: "aria2.getVersion", params: [$t]}' |
    curl -fsS -m 5 -o /dev/null --data-binary @- "$ARIA2/jsonrpc" 2>/dev/null
}

# A provider from the app's schema with the given fields set, as JSON. $4 is a jq object.
from_schema() { # app path implementation fields-json name
  call "$1" GET "$2/schema" | jq -c --arg impl "$3" --argjson set "$4" --arg name "$5" '
    [.[] | select(.implementation == $impl)][0]
    | .name = $name | .enable = true
    | .fields = [.fields[] | if $set[.name] != null then .value = $set[.name] else . end]'
}
has_named() { call "$1" GET "$2" | jq -e --arg n "$3" 'any(.[]; .name == $n)' >/dev/null; }

# Each connection is made once: a marker in the app's folder records it, so one the user removes
# in the app stays removed. Steps return 0 when connected (or already there), 2 when it can't be
# done yet (the other app isn't installed or running) and 1 on errors; only 0 is recorded.
once() { # app what step...
  m="$R/var/lib/$1/.homedroid-linked-$2"
  [ -e "$m" ] && return 0
  shift 2
  "$@" && touch "$m"
  return 0
}

add_qbittorrent() { # app category-field category
  qbt_up || return 2
  has_named "$1" /downloadclient qBittorrent && return 0
  body=$(from_schema "$1" /downloadclient QBittorrent \
    "{\"host\":\"127.0.0.1\",\"port\":8081,\"useSsl\":false,\"username\":\"\",\"password\":\"\",\"$2\":\"$3\"}" qBittorrent) || return 1
  call "$1" POST '/downloadclient?forceSave=true' "$body" >/dev/null || return 1
  log "$(title "$1") now sends downloads to qBittorrent"
}

# Radarr, Sonarr and Prowlarr talk to aria2 over XML-RPC at /rpc. aria2 has no categories, so
# downloads all land in its own folder (/media/Downloads), where the apps pick them up.
add_aria2() { # app
  aria2_up || return 2
  has_named "$1" /downloadclient aria2 && return 0
  body=$(from_schema "$1" /downloadclient Aria2 \
    "$(jq -nc --arg t "$(aria2_secret)" '{host: "127.0.0.1", port: 6800, rpcPath: "/rpc", useSsl: false, secretToken: $t}')" aria2) || return 1
  call "$1" POST '/downloadclient?forceSave=true' "$body" >/dev/null || return 1
  log "$(title "$1") now sends downloads to aria2"
}

add_root() { # app folder
  mkdir -p "$R$2"
  call "$1" GET /rootfolder | jq -e --arg p "$2" 'any(.[]; .path == $p or .path == ($p + "/"))' >/dev/null && return 0
  call "$1" POST /rootfolder "{\"path\":\"$2\"}" >/dev/null || return 1
  log "$(title "$1") keeps its library in $2"
}

add_to_prowlarr() { # radarr|sonarr
  up "$1" || return 2
  has_named prowlarr /applications "$(title "$1")" && return 0
  body=$(from_schema prowlarr /applications "$(title "$1")" \
    "{\"prowlarrUrl\":\"http://127.0.0.1:9696\",\"baseUrl\":\"http://127.0.0.1:$(port "$1")\",\"apiKey\":\"$(key "$1")\"}" "$(title "$1")") || return 1
  body=$(printf '%s' "$body" | jq -c '.syncLevel = "fullSync"')
  call prowlarr POST '/applications?forceSave=true' "$body" >/dev/null || return 1
  log "Prowlarr now gives its indexers to $(title "$1")"
}

# The Cloudflare solver (Homedroid's FlareSolverr-compatible module) is added as an indexer proxy with a "flaresolverr" tag. Prowlarr only sends an
# indexer through a proxy when both carry the same tag, so nothing changes until the user tags an
# indexer that Cloudflare blocks.
add_flaresolverr() {
  flare_up || return 2
  has_named prowlarr /indexerproxy FlareSolverr && return 0
  tag=$(call prowlarr GET /tag | jq -r '[.[] | select(.label == "flaresolverr")][0].id // empty') || return 1
  if [ -z "$tag" ]; then
    tag=$(call prowlarr POST /tag '{"label":"flaresolverr"}' | jq -r '.id // empty') || return 1
  fi
  [ -n "$tag" ] || return 1
  body=$(from_schema prowlarr /indexerproxy FlareSolverr "{\"host\":\"$FLARE/\"}" FlareSolverr) || return 1
  body=$(printf '%s' "$body" | jq -c --argjson t "$tag" '.tags = [$t]') || return 1
  call prowlarr POST '/indexerproxy?forceSave=true' "$body" >/dev/null || return 1
  log "Prowlarr can solve Cloudflare checks with FlareSolverr for indexers tagged flaresolverr"
}

# Every indexer in Prowlarr gets the "flaresolverr" tag, once, so the solver is used where a site
# shows a Cloudflare check without anything to set per indexer. This costs nothing elsewhere:
# Prowlarr sends a request through the proxy only after the site has answered with a Cloudflare
# check, and an app without tags (the ones made above) still gets every indexer. The ids already
# tagged are remembered, so an indexer whose tag the user removes stays as it is, and an indexer
# added later is tagged on a later pass.
tag_indexers() {
  has_named prowlarr /indexerproxy FlareSolverr || return 0
  tag=$(call prowlarr GET /tag | jq -r '[.[] | select(.label == "flaresolverr")][0].id // empty') || return 1
  [ -n "$tag" ] || return 0
  done=$R/var/lib/prowlarr/.homedroid-tagged-indexers
  ids=$(call prowlarr GET /indexer | jq -r --argjson t "$tag" '.[] | select((.tags // []) | index($t) | not) | .id') || return 1
  new=
  for id in $ids; do grep -qx "$id" "$done" 2>/dev/null || new="$new $id"; done
  [ -n "$new" ] || return 0
  body=$(printf '%s\n' $new | jq -Rn --argjson t "$tag" '{ids: [inputs | tonumber], tags: [$t], applyTags: "add"}') || return 1
  call prowlarr PUT /indexer/bulk "$body" >/dev/null || return 1
  printf '%s\n' $new >> "$done"
  log "Prowlarr's indexers are tagged flaresolverr, so Cloudflare checks are passed for them:$new"
}

# The tagging alone, on its own short pass: Prowlarr tests an indexer when it is added, and the test
# only uses the proxy for a tagged indexer, so a new one is tagged within seconds, not minutes.
tag_pass() {
  mkdir -p "$R/var/lib"
  ( flock 9 && tag_indexers ) 9>"$R/var/lib/.media-stack.lock"
  return 0
}

# One pass at a time: every app starts its own, often at the same moment, and two passes could
# each add the same connection.
link() {
  mkdir -p "$R/var/lib"
  ( flock 9 && link_now ) 9>"$R/var/lib/.media-stack.lock"
  return 0
}

link_now() {
  if up radarr; then
    once radarr qbittorrent add_qbittorrent radarr movieCategory radarr
    once radarr aria2 add_aria2 radarr
    once radarr root add_root radarr "$MEDIA/Movies"
  fi
  if up sonarr; then
    once sonarr qbittorrent add_qbittorrent sonarr tvCategory tv-sonarr
    once sonarr aria2 add_aria2 sonarr
    once sonarr root add_root sonarr "$MEDIA/Shows"
  fi
  if up prowlarr; then
    once prowlarr qbittorrent add_qbittorrent prowlarr category prowlarr
    once prowlarr aria2 add_aria2 prowlarr
    once prowlarr radarr add_to_prowlarr radarr
    once prowlarr sonarr add_to_prowlarr sonarr
    once prowlarr flaresolverr add_flaresolverr
    tag_indexers
  fi
  jellyfin_libraries
  return 0
}

run_app() {
  app=$1 name=$(title "$1")
  installed "$app" || { echo "$name is not installed"; exit 1; }
  recover_offline "$app" || true
  lockdown_unconfigured "$app" || true
  am=$(lower "$(xml_get "$R/var/lib/$app/config.xml" AuthenticationMethod)")
  case $am in
    ''|none)
      if [ -e "$(lan_marker "$app")" ]; then
        echo "Homedroid media stack: click Set up login here or open $name on this phone (http://127.0.0.1:$(port "$app")) to create your username and password. Once set, it opens to your network automatically."
      else
        echo "Homedroid media stack: click Set up login here or open $name on this phone (http://127.0.0.1:$(port "$app")) to create your username and password."
      fi
      ;;
    *)
      echo "Homedroid media stack: Homedroid connects $name to the other media apps for you."
      ;;
  esac
  # Keep unconfigured *arr apps on 127.0.0.1 until login is set, recover legacy locked-out
  # installs if sqlite3 wasn't available offline, then promote BindAddress once credentials exist.
  ( auth_guard "$app" ) &
  # Connect once the app answers, then look again every few minutes: for apps installed or
  # started later, and to retry anything that failed. Done connections cost one status check.
  ( wait_up "$app" && while :; do link; sleep 300; done ) &
  # Prowlarr also looks for new indexers every few seconds; the check is two small requests.
  if [ "$app" = prowlarr ]; then ( wait_up "$app" && while :; do tag_pass; sleep 15; done ) & fi
  exec "$R/opt/$name/$name" -nobrowser -data="$R/var/lib/$app"
}

# --- Seerr ---------------------------------------------------------------------------------
# Seerr's settings live in its own folder, mounted here at /var/lib/seerr. Its API key only works
# after its setup wizard (sign in with Jellyfin), so this waits for that, then adds Radarr and
# Sonarr unless the wizard already did.
seerr() { # method path [json]
  k=$(jq -r '.main.apiKey // empty' "$R/var/lib/seerr/settings.json" 2>/dev/null)
  [ -n "$k" ] || return 1
  if [ $# -ge 3 ]; then
    curl -fsS -m 30 -X "$1" -H "X-Api-Key: $k" -H 'Content-Type: application/json' --data-binary "$3" "http://127.0.0.1:5055/api/v1$2"
  else
    curl -fsS -m 30 -X "$1" -H "X-Api-Key: $k" "http://127.0.0.1:5055/api/v1$2"
  fi
}
profile() { # app -> "id name": HD-1080p if it exists, else the first profile
  call "$1" GET /qualityprofile | jq -r '(map(select(.name == "HD-1080p")) + .)[0] | "\(.id) \(.name)"'
}
seerr_add() { # radarr|sonarr folder
  sa=$1 dir=$2
  [ -e "$R/var/lib/seerr/.homedroid-linked-$sa" ] && return 0
  up "$sa" || return 2
  out=$(seerr GET "/settings/$sa") || return 1
  n=$(printf '%s' "$out" | jq -e 'if type == "array" then length else error("not a list") end') || return 1
  if [ "$n" != 0 ]; then touch "$R/var/lib/seerr/.homedroid-linked-$sa"; return 0; fi
  prof=$(profile "$sa") || return 1
  pid=${prof%% *} pname=${prof#* }
  body=$(jq -nc --arg n "$(title "$sa")" --argjson port "$(port "$sa")" --arg key "$(key "$sa")" \
    --argjson pid "$pid" --arg pname "$pname" --arg dir "$dir" '{
      name: $n, hostname: "127.0.0.1", port: $port, apiKey: $key, useSsl: false, baseUrl: "",
      activeProfileId: $pid, activeProfileName: $pname, activeDirectory: $dir, is4k: false,
      isDefault: true, externalUrl: "", syncEnabled: true, preventSearch: false, tags: [],
      minimumAvailability: "released", enableSeasonFolders: true, animeTags: [],
      seriesType: "standard", animeSeriesType: "anime"}') || return 1
  seerr POST "/settings/$sa" "$body" >/dev/null || return 1
  touch "$R/var/lib/seerr/.homedroid-linked-$sa"
  log "Seerr now sends requests to $(title "$sa")"
}
seerr_link() {
  apk info -e curl jq >/dev/null 2>&1 || apk add --no-cache curl jq >/dev/null
  echo "Homedroid media stack: open Seerr, choose Jellyfin and sign in at 127.0.0.1, port 8096. Radarr and Sonarr are added after that."
  while :; do
    if [ "$(seerr GET /settings/public 2>/dev/null | jq -r .initialized)" = true ]; then
      ok=1
      if installed radarr; then seerr_add radarr "$MEDIA/Movies" || ok=0; fi
      if installed sonarr; then seerr_add sonarr "$MEDIA/Shows" || ok=0; fi
      [ $ok = 1 ] && break
    fi
    sleep 30
  done
  # Stay up so the app counts as running; check again now and then for newly installed apps.
  while sleep 3600; do
    if installed radarr; then seerr_add radarr "$MEDIA/Movies"; fi
    if installed sonarr; then seerr_add sonarr "$MEDIA/Shows"; fi
  done
}

keys() {
  for a in prowlarr radarr sonarr; do installed "$a" && echo "$(title "$a"): $(key "$a")"; done
  k=$(jq -r '.main.apiKey // empty' "$R/var/lib/seerr/settings.json" 2>/dev/null) && [ -n "$k" ] && echo "Seerr: $k"
  return 0
}

case ${1:-} in
install) install_app "$2" ;;
run) run_app "$2" ;;
link) link ;;
tag) tag_pass ;;
libraries) jellyfin_libraries ;;
seerr-link) seerr_link ;;
keys) keys ;;
recover) shift; recover_cmd "$@" ;;
*) sed -n '4,12s/^# //p' "$0"; exit 2 ;;
esac
