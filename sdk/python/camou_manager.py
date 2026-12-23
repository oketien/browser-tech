"""Camou Manager SDK for Python.

Manage profiles through the app's local API and drive a running profile with
Playwright. One file, standard library only (Python 3.8+): copy it next to
your script, or `pip install` the folder it sits in.

    from playwright.sync_api import sync_playwright
    from camou_manager import CamouManager

    cm = CamouManager()  # finds the running app (Automation > API must be on)
    p = cm.create_profile(name="Shop 1", engine="camouwolf",
                          proxy="socks5://user:pass@1.2.3.4:1080")
    with sync_playwright() as pw:
        browser, context = cm.connect(pw, p["id"])
        page = context.pages[0] if context.pages else context.new_page()
        page.goto("https://example.com")
        print(page.title())
    cm.stop(p["id"])

Playwright must have the same major.minor version as the app's engine (see
`cm.status()` or the error message): `pip install "playwright==1.62.*"`.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

__all__ = ["CamouManager", "ApiError", "discover"]
__version__ = "1.0.0"

APP_ID = "dev.camoumanager.desktop"


class ApiError(Exception):
    """An error the API answered with (or could not be reached)."""

    def __init__(self, status, code, message):
        super().__init__("[{}] {}".format(code, message))
        self.status = status
        self.code = code
        self.message = message


def _data_dirs():
    env = os.environ.get("CAMOU_MANAGER_DATA")
    if env:
        yield Path(env)
    home = Path.home()
    if sys.platform == "win32":
        yield Path(os.environ.get("APPDATA") or home / "AppData" / "Roaming") / APP_ID
    elif sys.platform == "darwin":
        yield home / "Library" / "Application Support" / APP_ID
    else:
        yield Path(os.environ.get("XDG_DATA_HOME") or home / ".local" / "share") / APP_ID


def discover():
    """(url, token) of the running app: CAMOU_API_URL and CAMOU_API_TOKEN, or
    the api.json the app writes while its API is on (CAMOU_MANAGER_DATA points
    at a portable install's data folder)."""
    url, token = os.environ.get("CAMOU_API_URL"), os.environ.get("CAMOU_API_TOKEN")
    if url and token:
        return url.rstrip("/"), token
    for d in _data_dirs():
        f = d / "api.json"
        if f.is_file():
            info = json.loads(f.read_text(encoding="utf-8"))
            return info["url"].rstrip("/"), info["token"]
    raise ApiError(0, "not_found", "Camou Manager's API is not on: turn it on in Automation > API, "
                   "or set CAMOU_API_URL and CAMOU_API_TOKEN")


def _q(s):
    return urllib.parse.quote(str(s), safe="")


def _camel(name):
    head, *rest = name.split("_")
    return head + "".join(w[:1].upper() + w[1:] for w in rest)


def _bool(v):
    return None if v is None else ("true" if v else "false")


class CamouManager:
    """A client for the local API. Every method returns the API's JSON."""

    def __init__(self, url=None, token=None, timeout=300):
        if not (url and token):
            found_url, found_token = discover()
            url, token = url or found_url, token or found_token
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    # ------------------------------------------------------------ plumbing

    def request(self, method, path, body=None, query=None):
        q = {k: v for k, v in (query or {}).items() if v is not None}
        url = self.url + "/api/v1" + path + ("?" + urllib.parse.urlencode(q) if q else "")
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", "Bearer " + self.token)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read().decode("utf-8") or "null")
        except urllib.error.HTTPError as e:
            try:
                err = json.loads(e.read().decode("utf-8"))["error"]
                raise ApiError(e.code, err.get("code", "error"), err.get("message", "")) from None
            except (ValueError, KeyError, TypeError):
                raise ApiError(e.code, "error", e.reason) from None
        except urllib.error.URLError as e:
            raise ApiError(0, "unreachable", "cannot reach Camou Manager at {} ({}): is the app running, with "
                           "Automation > API on?".format(self.url, e.reason)) from None

    # ------------------------------------------------------------ app

    def status(self):
        return self.request("GET", "/status")

    # ------------------------------------------------------------ profiles

    def profiles(self, search=None, group=None, tag=None, engine=None, running=None, trash=False, limit=None, offset=None):
        """Profiles that match; `group` is a group's id or name."""
        return self.request("GET", "/profiles", query={
            "search": search, "group": group, "tag": tag, "engine": engine,
            "running": _bool(running), "trash": _bool(trash) if trash else None,
            "limit": limit, "offset": offset,
        })["items"]

    def profile(self, profile_id):
        return self.request("GET", "/profiles/" + profile_id)

    def find(self, name):
        """The profile with exactly this name, or None."""
        return next((p for p in self.profiles(search=name) if p["name"] == name), None)

    def create_profiles(self, count=1, name_pattern=None, **settings):
        """Make `count` profiles. Settings as in the app: name, engine
        ("camouwolf" or "camoucat"), os, group (name or id), tags, notes,
        proxy (one line such as "socks5://user:pass@host:port", or "none"),
        startUrls, ... Returns the new profiles."""
        body = dict(settings)
        body["count"] = count
        if name_pattern:
            body["namePattern"] = name_pattern
        return self.request("POST", "/profiles", body)["items"]

    def create_profile(self, **settings):
        return self.create_profiles(1, **settings)[0]

    def update_profile(self, profile_id, **patch):
        """Change settings (the same keys as create_profile)."""
        return self.request("PATCH", "/profiles/" + profile_id, patch)

    def delete_profile(self, profile_id, permanent=False):
        """To the trash, or for good."""
        return self.request("DELETE", "/profiles/" + profile_id, query={"permanent": _bool(permanent) if permanent else None})

    def restore_profile(self, profile_id):
        return self.request("POST", "/profiles/{}/restore".format(profile_id))

    def regenerate_fingerprint(self, profile_id, os=None):
        return self.request("POST", "/profiles/{}/fingerprint".format(profile_id), {"os": os} if os else {})

    # ------------------------------------------------------------ running

    def start(self, profile_id, headless=False, remote_debugging=False, url=None):
        """Open the profile (or find it open). The answer's "automation" says
        where to connect: playwright.wsEndpoint, and cdp when the port is open."""
        body = {"headless": headless, "remoteDebugging": remote_debugging}
        if url:
            body["url"] = url
        return self.request("POST", "/profiles/{}/start".format(profile_id), body)

    def stop(self, profile_id):
        """Close the profile; returns once its data is put away."""
        return self.request("POST", "/profiles/{}/stop".format(profile_id))

    def kill(self, profile_id):
        return self.request("POST", "/profiles/{}/kill".format(profile_id))

    def automation(self, profile_id):
        return self.request("GET", "/profiles/{}/automation".format(profile_id))

    def open_url(self, profile_id, url):
        return self.request("POST", "/profiles/{}/open".format(profile_id), {"url": url})

    def tabs(self, profile_id):
        return self.request("GET", "/profiles/{}/tabs".format(profile_id))

    def running(self):
        return self.request("GET", "/running")["items"]

    def stop_all(self):
        return self.request("POST", "/stop-all")

    # ------------------------------------------------------------ data

    def cookies(self, profile_id, expired=False):
        return self.request("GET", "/profiles/{}/cookies".format(profile_id), query={"expired": _bool(expired) if expired else None})

    def set_cookies(self, profile_id, cookies=None, text=None, replace=False):
        """Add cookies: a list of {name, value, domain, path, ...}, or the text
        of a cookie file (Netscape cookies.txt or JSON). replace=True clears
        the profile's cookies first (with text)."""
        if text is not None:
            return self.request("POST", "/profiles/{}/cookies".format(profile_id), {"text": text, "replace": replace})
        return self.request("POST", "/profiles/{}/cookies".format(profile_id), {"cookies": cookies or []})

    # ------------------------------------------------------------ library

    def groups(self):
        return self.request("GET", "/groups")["items"]

    def create_group(self, name, color=None):
        return self.request("POST", "/groups", {"name": name, "color": color})

    def proxies(self):
        return self.request("GET", "/proxies")["items"]

    def add_proxy(self, line, name=None):
        """Add a proxy to the library from one line ("socks5://user:pass@host:port", a vless:// or hysteria2:// link)."""
        return self.request("POST", "/proxies", {"line": line, "name": name})

    def check_proxies(self, ids=None, lookup=True):
        """Check library proxies (all without ids). Each item's "check" has ok, ip,
        country, latencyMs, type, and udp / udpIp / udpError: whether it carries
        UDP, and the address UDP leaves from."""
        return self.request("POST", "/proxies/check", {"ids": ids, "lookup": lookup})

    def extensions(self):
        return self.request("GET", "/extensions")["items"]

    # ------------------------------------------------------------ recipes

    def recipes(self):
        return self.request("GET", "/recipes")["items"]

    def recipe(self, recipe):
        """A recipe with its steps, by id or name."""
        return self.request("GET", "/recipes/" + _q(recipe))

    def create_recipe(self, recipe):
        """A recipe exported from the app (the parsed file), or {"name", "steps", "variables"}."""
        return self.request("POST", "/recipes", recipe)

    def update_recipe(self, recipe, **patch):
        return self.request("PATCH", "/recipes/" + _q(recipe), patch)

    def delete_recipe(self, recipe):
        return self.request("DELETE", "/recipes/" + _q(recipe))

    def run_recipe(self, recipe, profiles=None, groups=None, tags=None, vars=None, wait=True, poll=60, **options):
        """Runs a recipe in profiles (ids or names), groups and tags.

        Other options: data_table, data_mode ("byProfile", "inOrder",
        "eachRow"), concurrency, headless, keep_open, retries, tab,
        step_delay_min, step_delay_max, step_timeout_ms, output_table.
        With wait (the default) this returns the finished run.
        """
        body = {"profiles": profiles or [], "groups": groups or [], "tags": tags or [], "vars": vars or {}}
        for k, v in options.items():
            body[_camel(k)] = v
        run = self.request("POST", "/recipes/{}/run".format(_q(recipe)), body)
        return self.wait_run(run["id"], poll=poll) if wait else run

    def runs(self, recipe=None, limit=50):
        return self.request("GET", "/runs", query={"recipe": recipe, "limit": limit})["items"]

    def run(self, run_id, wait=0):
        """One run; with wait (seconds) the answer comes when it ends or the time is up."""
        return self.request("GET", "/runs/" + _q(run_id), query={"wait": wait or None})

    def wait_run(self, run_id, poll=60):
        while True:
            r = self.run(run_id, wait=min(poll, max(1, int(self.timeout) - 5)))
            if r["state"] != "running":
                return r

    def cancel_run(self, run_id):
        return self.request("POST", "/runs/{}/cancel".format(_q(run_id)))

    # ------------------------------------------------------------ tables

    def tables(self):
        return self.request("GET", "/tables")["items"]

    def table_rows(self, table, offset=0, limit=1000, search=None):
        """Rows of a table (by id or name) as a list of dicts."""
        return self.request("GET", "/tables/{}/rows".format(_q(table)), query={"offset": offset, "limit": limit, "search": search})["rows"]

    def append_rows(self, table, rows):
        """Adds rows (dicts) to a table, made when no table has the name."""
        return self.request("POST", "/tables/{}/rows".format(_q(table)), {"rows": list(rows)})

    def delete_table(self, table):
        return self.request("DELETE", "/tables/" + _q(table))

    # ------------------------------------------------------------ schedules

    def tasks(self):
        return self.request("GET", "/tasks")["tasks"]

    def run_task(self, task_id):
        """A recipe task: its run. An AI agent task: {"started", "kind": "agent", "taskId", "chatId"}."""
        return self.request("POST", "/tasks/{}/run".format(_q(task_id)))

    # ------------------------------------------------------------ the user in the AI agent's loop

    def agent_handoff(self):
        """{"questions", "holds", "driving"}: what the app's AI agent asks, the profiles the user has taken over."""
        return self.request("GET", "/agent/handoff")

    def answer_question(self, question_id, answer):
        """Answers a question of the AI agent (an id from agent_handoff()["questions"])."""
        return self.request("POST", "/agent/questions/{}/answer".format(_q(question_id)), {"answer": str(answer)})

    def dismiss_question(self, question_id):
        """Closes a question without an answer: the agent goes on without it."""
        return self.request("POST", "/agent/questions/{}/answer".format(_q(question_id)), {"dismiss": True})

    def take_control(self, profile_id, reason=None):
        """Takes a running profile from the AI agent and MCP clients until return_control."""
        return self.request("POST", "/profiles/{}/take-control".format(_q(profile_id)), {"reason": reason} if reason else {})

    def return_control(self, profile_id, note=None):
        """Gives a profile back; the agent that waited reads the note and the page as it is now."""
        return self.request("POST", "/profiles/{}/return-control".format(_q(profile_id)), {"note": note} if note else {})

    # ------------------------------------------------------------ Playwright

    def _playwright_target(self, playwright, profile_id, start_options):
        s = self.start(profile_id, **start_options)
        a = s["automation"]["playwright"]
        _check_version(a["version"])
        return getattr(playwright, a["browserType"]), a["wsEndpoint"]

    def connect(self, playwright, profile_id, **start_options):
        """Open the profile and connect Playwright (sync API) to it. Returns
        (browser, context): the context is the profile itself, with its
        cookies, fingerprint and proxy. browser.close() only disconnects."""
        browser_type, ws = self._playwright_target(playwright, profile_id, start_options)
        browser = browser_type.connect(ws)
        return browser, browser.contexts[0]

    async def connect_async(self, playwright, profile_id, **start_options):
        """connect() for Playwright's async API."""
        import asyncio

        loop = asyncio.get_running_loop()
        browser_type, ws = await loop.run_in_executor(None, lambda: self._playwright_target(playwright, profile_id, start_options))
        browser = await browser_type.connect(ws)
        return browser, browser.contexts[0]


def _check_version(server):
    """Refuse a Playwright of another major.minor than the app's engine. It may
    connect, but it is not supported and can fail later without a clear error."""
    try:
        from importlib.metadata import version

        client = version("playwright")
    except Exception:
        return
    if client.split(".")[:2] != server.split(".")[:2]:
        want = ".".join(server.split(".")[:2])
        raise ApiError(0, "version", "Playwright {} is not supported with the app's engine (Playwright {}): "
                       "pip install \"playwright=={}.*\"".format(client, server, want))
