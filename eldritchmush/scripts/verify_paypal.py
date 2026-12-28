"""Verify PayPal credentials + plan id work end-to-end.

Reads PAYPAL_CLIENT_ID / PAYPAL_SECRET / PAYPAL_PLAN_ID / PAYPAL_MODE
from the environment (use `railway run python3 verify_paypal.py` to
inject them from Railway without printing the secrets in chat).

Tries each mode (sandbox first, then live) and reports which one the
credentials authenticate against — that's the mode you need to set
PAYPAL_MODE to. Then fetches the plan by PAYPAL_PLAN_ID and confirms
it exists in that mode.

Prints NO secrets.
"""
import base64
import os
import sys

import requests


def _try_auth(client_id, secret, base):
    basic = base64.b64encode(f"{client_id}:{secret}".encode()).decode()
    try:
        r = requests.post(
            f"{base}/v1/oauth2/token",
            headers={"Authorization": f"Basic {basic}", "Accept": "application/json"},
            data={"grant_type": "client_credentials"},
            timeout=10,
        )
    except Exception as exc:
        return None, f"network: {exc!r}"
    if r.status_code == 200:
        return r.json().get("access_token"), None
    return None, f"HTTP {r.status_code}"


def main():
    client_id = os.environ.get("PAYPAL_CLIENT_ID") or ""
    secret = os.environ.get("PAYPAL_SECRET") or ""
    plan_id = os.environ.get("PAYPAL_PLAN_ID") or ""
    set_mode = (os.environ.get("PAYPAL_MODE") or "").lower()

    print(f"PAYPAL_CLIENT_ID    set? {'yes' if client_id else 'NO'}  ({len(client_id)} chars)")
    print(f"PAYPAL_SECRET       set? {'yes' if secret else 'NO'}  ({len(secret)} chars)")
    print(f"PAYPAL_PLAN_ID      set? {'yes' if plan_id else 'NO'}  ({plan_id[:10] + '…' if plan_id else ''})")
    print(f"PAYPAL_MODE         set? {set_mode or '(unset → defaults to sandbox)'}")
    print()

    if not client_id or not secret:
        sys.exit("Credentials missing — abort.")

    bases = {
        "sandbox": "https://api-m.sandbox.paypal.com",
        "live": "https://api-m.paypal.com",
    }
    working_mode = None
    working_token = None
    for mode, base in bases.items():
        print(f"→ trying {mode} ({base}) ...")
        token, err = _try_auth(client_id, secret, base)
        if token:
            print(f"  ✓ credentials work in {mode}")
            working_mode = mode
            working_token = token
            working_base = base
            break
        else:
            print(f"  ✗ failed: {err}")

    if not working_token:
        sys.exit("Credentials don't authenticate in either mode. Wrong client_id/secret.")

    print()
    print(f"Credentials belong to: {working_mode.upper()}")
    if set_mode and set_mode != working_mode:
        print(f"⚠  PAYPAL_MODE is set to '{set_mode}' but credentials are {working_mode}. MISMATCH.")
        print(f"   Fix: set PAYPAL_MODE={working_mode} on Railway.")
    elif not set_mode and working_mode == "live":
        print(f"⚠  PAYPAL_MODE is unset (defaults to sandbox) but credentials are LIVE.")
        print(f"   Fix: set PAYPAL_MODE=live on Railway.")
    else:
        print(f"✓ PAYPAL_MODE is correctly set (or default matches credentials).")
    print()

    if not plan_id:
        print("No PAYPAL_PLAN_ID — skipping plan check.")
        return

    print(f"→ fetching plan {plan_id[:12]}… in {working_mode}…")
    r = requests.get(
        f"{working_base}/v1/billing/plans/{plan_id}",
        headers={"Authorization": f"Bearer {working_token}", "Accept": "application/json"},
        timeout=10,
    )
    if r.status_code == 200:
        plan = r.json()
        print(f"  ✓ plan found")
        print(f"    name:   {plan.get('name')}")
        print(f"    status: {plan.get('status')}")
        cycles = plan.get("billing_cycles", [])
        if cycles:
            price = cycles[0].get("pricing_scheme", {}).get("fixed_price", {})
            freq = cycles[0].get("frequency", {})
            print(f"    price:  {price.get('value')} {price.get('currency_code')} "
                  f"per {freq.get('interval_count')} {freq.get('interval_unit')}")
    elif r.status_code == 404:
        print(f"  ✗ plan NOT FOUND in {working_mode}.")
        print(f"    Either the plan id is wrong, or it belongs to the other mode.")
    else:
        print(f"  ✗ HTTP {r.status_code}: {r.text[:200]}")


if __name__ == "__main__":
    main()
