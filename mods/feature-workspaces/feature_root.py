#!/usr/bin/env python3
import json
import os
import re
import sys
import tempfile

MARKER = "herdr-feature-workspaces/v1"


def fail(message):
    raise RuntimeError(message)


def base_directory():
    return os.path.abspath(os.path.join(os.path.expanduser("~"), ".herdr", "features"))


def checked_root(value, require_existing):
    root = os.path.abspath(value)
    base = base_directory()
    if os.path.dirname(root) != base:
        fail("feature directory must be a direct child of ~/.herdr/features")
    if os.path.lexists(root) and os.path.islink(root):
        fail("feature directory cannot be a symlink")
    if require_existing and not os.path.isdir(root):
        fail("managed feature directory is missing")
    return root


def clean_name(value):
    name = re.sub(r"[^\w.-]+", "-", str(value), flags=re.UNICODE).strip("-.")
    return name or "worktree"


def validate_member(member):
    if not isinstance(member, dict) or not isinstance(member.get("path"), str) or not member["path"].strip():
        fail("invalid worktree member")
    target = os.path.abspath(member["path"])
    if not os.path.isdir(target):
        fail("worktree path is missing: " + target)
    return {
        "path": target,
        "repository": str(member.get("repository") or "repository"),
        "branch": str(member.get("branch") or "detached"),
    }


def make_alias(member, used):
    base = clean_name(member["repository"] + "-" + member["branch"])
    alias = base
    index = 2
    while alias in used or alias in {"context.md", ".herdr-feature-workspaces.json"}:
        alias = base + "-" + str(index)
        index += 1
    used.add(alias)
    return alias


def manifest_path(root):
    return os.path.join(root, ".herdr-feature-workspaces.json")


def read_manifest(root, feature_id):
    path = manifest_path(root)
    if os.path.islink(path):
        fail("feature ownership manifest cannot be a symlink")
    try:
        with open(path, "r", encoding="utf-8") as stream:
            manifest = json.load(stream)
    except (OSError, json.JSONDecodeError) as error:
        fail("could not read feature ownership manifest: " + str(error))
    if manifest.get("marker") != MARKER or manifest.get("featureId") != feature_id:
        fail("feature ownership manifest does not match this group")
    if not isinstance(manifest.get("links"), list):
        fail("invalid feature ownership manifest")
    names = set()
    targets = set()
    for link in manifest["links"]:
        name = link.get("name") if isinstance(link, dict) else None
        target = link.get("target") if isinstance(link, dict) else None
        if not isinstance(name, str) or os.path.basename(name) != name or name in {"", ".", "..", "context.md", ".herdr-feature-workspaces.json"} or name in names:
            fail("invalid or duplicate link name in feature ownership manifest")
        if not isinstance(target, str) or not os.path.isabs(target) or target in targets:
            fail("invalid or duplicate link target in feature ownership manifest")
        names.add(name)
        targets.add(target)
    return manifest


def write_manifest(root, manifest):
    fd, temporary = tempfile.mkstemp(prefix=".feature-manifest-", dir=root)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(manifest, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temporary, manifest_path(root))
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def context_text(name):
    return "\n".join([
        "# " + name,
        "",
        "## shared context",
        "",
        "Add research, decisions, and instructions shared by the worktrees in this feature.",
        "",
        "Each repository is available in a sibling directory. Git changes stay in that repository's worktree.",
        "",
    ])


def create(root_value, feature_id, name, members_value):
    root = checked_root(root_value, False)
    os.makedirs(os.path.dirname(root), exist_ok=True)
    os.mkdir(root)
    created_links = []
    created_files = []
    try:
        members = [validate_member(member) for member in json.loads(members_value)]
        links = []
        used = set()
        for member in members:
            alias = make_alias(member, used)
            link_path = os.path.join(root, alias)
            os.symlink(member["path"], link_path)
            created_links.append((link_path, member["path"]))
            links.append({"name": alias, "target": member["path"]})
        context_path = os.path.join(root, "context.md")
        with open(context_path, "x", encoding="utf-8") as stream:
            stream.write(context_text(name))
        created_files.append(context_path)
        manifest = {"marker": MARKER, "featureId": feature_id, "links": links}
        with open(manifest_path(root), "x", encoding="utf-8") as stream:
            json.dump(manifest, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        created_files.append(manifest_path(root))
        print(json.dumps({"rootPath": root, "links": links}))
    except Exception:
        for link_path, target in reversed(created_links):
            try:
                if os.path.islink(link_path) and os.readlink(link_path) == target:
                    os.unlink(link_path)
            except OSError:
                pass
        for path in reversed(created_files):
            try:
                os.unlink(path)
            except OSError:
                pass
        try:
            os.rmdir(root)
        except OSError:
            pass
        raise


def add_member(root_value, feature_id, member_value):
    root = checked_root(root_value, True)
    manifest = read_manifest(root, feature_id)
    member = validate_member(json.loads(member_value))
    existing = [link for link in manifest["links"] if link.get("target") == member["path"]]
    if existing:
        if len(existing) != 1:
            fail("multiple ownership entries point at this worktree")
        link_path = os.path.join(root, existing[0]["name"])
        if os.path.lexists(link_path):
            if not os.path.islink(link_path) or os.readlink(link_path) != member["path"]:
                fail("refusing to replace a feature-root entry that no longer matches its manifest")
            print(json.dumps({"changed": False}))
            return
        os.symlink(member["path"], link_path)
        print(json.dumps({"changed": True, "name": existing[0]["name"]}))
        return
    used = {str(link.get("name")) for link in manifest["links"]}
    alias = make_alias(member, used)
    link_path = os.path.join(root, alias)
    if os.path.lexists(link_path):
        fail("refusing to overwrite an existing feature-root entry: " + alias)
    os.symlink(member["path"], link_path)
    manifest["links"].append({"name": alias, "target": member["path"]})
    try:
        write_manifest(root, manifest)
    except Exception:
        if os.path.islink(link_path) and os.readlink(link_path) == member["path"]:
            os.unlink(link_path)
        raise
    print(json.dumps({"changed": True, "name": alias}))


def remove_member(root_value, feature_id, target_value):
    root = checked_root(root_value, True)
    target = os.path.abspath(target_value)
    manifest = read_manifest(root, feature_id)
    matches = [link for link in manifest["links"] if link.get("target") == target]
    if not matches:
        print(json.dumps({"changed": False}))
        return
    if len(matches) != 1:
        fail("multiple ownership entries point at this worktree")
    link = matches[0]
    link_path = os.path.join(root, link["name"])
    if os.path.lexists(link_path):
        if not os.path.islink(link_path) or os.readlink(link_path) != target:
            fail("refusing to remove a feature-root entry that no longer matches its manifest")
        os.unlink(link_path)
    manifest["links"].remove(link)
    write_manifest(root, manifest)
    print(json.dumps({"changed": True, "name": link["name"]}))


def main(argv):
    if len(argv) < 2:
        fail("expected create, add, or remove command")
    action = argv[1]
    if action == "create" and len(argv) == 6:
        create(*argv[2:])
    elif action == "add" and len(argv) == 5:
        add_member(*argv[2:])
    elif action == "remove" and len(argv) == 5:
        remove_member(*argv[2:])
    else:
        fail("invalid feature-root arguments")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
