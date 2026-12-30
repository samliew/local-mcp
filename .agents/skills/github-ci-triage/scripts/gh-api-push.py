#!/usr/bin/env python3
"""Commit and push multi-file updates via the GitHub Git Data API.

Usage:
  GH_TOKEN=... python3 .agents/skills/github-ci-triage/scripts/gh-api-push.py \\
    --repo samliew/local-mcp --branch main \\
    --message "00XXX Commit message" \\
    --files path/a.js path/b.md [--delete old/path.md] [--expected-parent <sha>]
"""

import argparse
import base64
import json
import os
import stat
import sys
import urllib.request

USER_AGENT = (
    "Mozilla/5.0 (compatible; Google-Agent; "
    "+https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)"
)


def gh_request(token, method, path, body=None):
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
    }
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"https://api.github.com{path}", data=data, headers=headers, method=method
    )
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(
        description="Push files to GitHub using the Git Data API without git push."
    )
    parser.add_argument("--repo", required=True, help="owner/repo (e.g. samliew/local-mcp)")
    parser.add_argument("--branch", default="main", help="Target branch (default: main)")
    parser.add_argument("--message", required=True, help="Commit message")
    parser.add_argument("--files", nargs="*", default=[], help="Relative file paths to upload")
    parser.add_argument("--delete", nargs="*", default=[], help="Relative file paths to delete")
    parser.add_argument("--expected-parent", default=None, help="Fail if remote HEAD differs")
    args = parser.parse_args()

    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token:
        print("Error: set GH_TOKEN or GITHUB_TOKEN in the environment.", file=sys.stderr)
        sys.exit(2)

    if not args.files and not args.delete:
        print("Error: provide at least one --files or --delete path.", file=sys.stderr)
        sys.exit(2)

    ref = gh_request(token, "GET", f"/repos/{args.repo}/git/ref/heads/{args.branch}")
    parent_sha = ref["object"]["sha"]
    if args.expected_parent and parent_sha != args.expected_parent:
        print(
            f"Error: remote {args.branch} HEAD is {parent_sha}, expected {args.expected_parent}.",
            file=sys.stderr,
        )
        sys.exit(1)

    parent_commit = gh_request(token, "GET", f"/repos/{args.repo}/git/commits/{parent_sha}")
    base_tree_sha = parent_commit["tree"]["sha"]

    tree_entries = []
    for rel in args.files:
        norm = rel.replace("\\", "/")
        with open(rel, "rb") as f:
            raw = f.read()
        mode = "100755" if (os.stat(rel).st_mode & stat.S_IXUSR) else "100644"
        blob = gh_request(
            token,
            "POST",
            f"/repos/{args.repo}/git/blobs",
            {"content": base64.b64encode(raw).decode("ascii"), "encoding": "base64"},
        )
        tree_entries.append({"path": norm, "mode": mode, "type": "blob", "sha": blob["sha"]})

    for rel in args.delete:
        norm = rel.replace("\\", "/")
        tree_entries.append({"path": norm, "mode": "100644", "type": "blob", "sha": None})

    new_tree = gh_request(
        token,
        "POST",
        f"/repos/{args.repo}/git/trees",
        {"base_tree": base_tree_sha, "tree": tree_entries},
    )
    new_commit = gh_request(
        token,
        "POST",
        f"/repos/{args.repo}/git/commits",
        {"message": args.message, "tree": new_tree["sha"], "parents": [parent_sha]},
    )
    gh_request(
        token,
        "PATCH",
        f"/repos/{args.repo}/git/refs/heads/{args.branch}",
        {"sha": new_commit["sha"], "force": False},
    )
    print(f"Pushed {new_commit['sha']} to {args.repo}@{args.branch} (+{len(args.files)} -{len(args.delete)})")


if __name__ == "__main__":
    main()
