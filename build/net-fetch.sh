#!/usr/bin/env bash
# net-fetch.sh — `curl` with retries, for the GitHub endpoints our CI depends on.
#
# GitHub Actions runners share IPs, so api.github.com and raw.githubusercontent.com
# answer 429 (and the occasional 502) for everyone behind them at once. A bare
# `curl -fsSL` turns that into a red release that only needs a rerun to go green:
# 2026-11-29 the rc.13 release failed three times on 429 in "Resolve versions",
# "Resolve the upstream tag" and the WSL acceptance "Resolve tag" step.
#
# Retries the rate-limit answers (403 with an exhausted quota, 408, 429), the
# server errors (500, 502, 503, 504) and the transient curl failures
# (7 connect, 18 partial, 28 timeout, 35 handshake, 52 empty reply, 56 recv),
# with exponential backoff plus jitter and `Retry-After` when GitHub sends one.
# Everything else (404, 401, plain 403) fails on the first attempt, so a real
# permission or path error is not hidden behind six sleeps.
#
# Usage: build/net-fetch.sh [-fsSL] [-H 'Authorization: Bearer …'] <url>
#        build/net-fetch.sh -- <curl args…>   (arguments after -- go to curl verbatim)
#
# Tunables (env): NET_FETCH_ATTEMPTS (6), NET_FETCH_BASE_DELAY (2 seconds),
# NET_FETCH_MAX_DELAY (60 seconds). The body goes to stdout, so this composes
# exactly like `curl` in a pipeline.
set -uo pipefail

attempts="${NET_FETCH_ATTEMPTS:-6}"
base_delay="${NET_FETCH_BASE_DELAY:-2}"
max_delay="${NET_FETCH_MAX_DELAY:-60}"

args=("$@")
if [ "${1:-}" = "--" ]; then
	args=("${@:2}")
fi

curl_bin="${NET_FETCH_CURL:-curl}"
body="$(mktemp)"
headers="$(mktemp)"
trap 'rm -f "$body" "$headers"' EXIT

attempt=1
while :; do
	stderr_file="$(mktemp)"
	code="$("$curl_bin" -sS -o "$body" -D "$headers" -w '%{http_code}' "${args[@]}" 2>"$stderr_file")"
	rc=$?
	detail="$(cat "$stderr_file")"
	rm -f "$stderr_file"

	if [ "$rc" -eq 0 ] && [[ "$code" =~ ^2 ]]; then
		cat "$body"
		exit 0
	fi

	retryable=0
	case "$rc" in
		7|18|28|35|52|56) retryable=1 ;;
	esac
	case "$code" in
		408|429|500|502|503|504) retryable=1 ;;
		403)
			# A plain 403 is "you may not"; only an exhausted quota is worth retrying.
			if grep -qi 'x-ratelimit-remaining: *0' "$headers" 2>/dev/null || grep -qi 'rate limit' "$body" "$headers" 2>/dev/null; then
				retryable=1
			fi
			;;
	esac

	if [ "$retryable" -eq 0 ] || [ "$attempt" -ge "$attempts" ]; then
		printf 'net-fetch: giving up after %d attempt(s): http %s, curl exit %d%s\n' \
			"$attempt" "${code:-000}" "$rc" "${detail:+: $detail}" >&2
		# curl's own exit code when there is one, otherwise the HTTP status class.
		[ "$rc" -ne 0 ] && exit "$rc"
		exit 22
	fi

	sleep_for="$((base_delay * (1 << (attempt - 1))))"
	retry_after="$(awk 'BEGIN{IGNORECASE=1} /^retry-after:/{gsub("\r",""); print $2}' "$headers" 2>/dev/null | tail -1)"
	if [[ "$retry_after" =~ ^[0-9]+$ ]] && [ "$retry_after" -gt "$sleep_for" ]; then
		sleep_for="$retry_after"
	fi
	[ "$sleep_for" -gt "$max_delay" ] && sleep_for="$max_delay"
	if [ "$sleep_for" -gt 0 ]; then
		sleep_for=$((sleep_for + RANDOM % (sleep_for / 2 + 1)))
	fi

	printf 'net-fetch: attempt %d/%d got http %s (curl exit %d); retrying in %ss\n' \
		"$attempt" "$attempts" "${code:-000}" "$rc" "$sleep_for" >&2
	sleep "$sleep_for"
	attempt=$((attempt + 1))
done
