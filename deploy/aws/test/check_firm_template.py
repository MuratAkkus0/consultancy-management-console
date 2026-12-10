"""Structural checks for deploy/aws/firm/firm-bucket.cfn.yaml (AKK-811).

Run by deploy/aws/test/templates.test.sh with an interpreter that has the
pinned cfn-lint installed (its YAML decoder understands !Ref, !Sub, ...).

  python check_firm_template.py <template>             # check the template
  python check_firm_template.py --mutations <template> # every known-bad
      variant of the template must be rejected (proves the checks bite)

Prints one problem per line; exit 1 if any.
"""

import re
import sys

from cfnlint.decode import decode_str

REGION = "eu-central-1"
BUCKET = "DocumentsBucket"
BUCKET_ARN = {"Fn::GetAtt": [BUCKET, "Arn"]}
PRIVATE_OBJECTS = {"Fn::Sub": "${" + BUCKET + ".Arn}/private/*"}
OBJECT_ACTIONS = {
    "s3:PutObject",
    "s3:GetObject",
    "s3:DeleteObject",
    "s3:DeleteObjectVersion",
}
# No s3:GetBucketLocation: the SDK v3 client has an explicit region (Aegis, AKK-812).
ALLOWED_ROLE_ACTIONS = OBJECT_ACTIONS | {"s3:ListBucket"}
MAX_SESSION_SECONDS = 3600
MAX_NONCURRENT_DAYS = 7
ALLOWED_TYPES = {"AWS::S3::Bucket", "AWS::S3::BucketPolicy", "AWS::IAM::Role"}
REQUIRED_PARAMS = {
    "BrokerPrincipalArn",
    "ExternalId",
    "WebHost",
    "RetentionDays",
    "NoncurrentVersionDays",
}
REQUIRED_OUTPUTS = {"BucketName", "Region", "RoleArn"}


def as_list(v):
    if v is None:
        return []
    return v if isinstance(v, list) else [v]


def plain(v):
    """cfn-lint wraps strings and dicts in node classes; compare as plain data."""
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    if isinstance(v, str):
        return str(v)
    return v


def walk_strings(v):
    if isinstance(v, dict):
        for k, x in v.items():
            yield str(k)
            yield from walk_strings(x)
    elif isinstance(v, list):
        for x in v:
            yield from walk_strings(x)
    elif isinstance(v, str):
        yield v


def policy_documents(resources):
    for name, r in resources.items():
        props = r.get("Properties", {})
        if r.get("Type") == "AWS::S3::BucketPolicy":
            yield name + ".PolicyDocument", props.get("PolicyDocument", {})
        if r.get("Type") == "AWS::IAM::Role":
            yield name + ".AssumeRolePolicyDocument", props.get(
                "AssumeRolePolicyDocument", {}
            )
            for p in props.get("Policies", []):
                yield name + "." + str(p.get("PolicyName")), p.get(
                    "PolicyDocument", {}
                )


def check(text):
    problems = []
    tpl, matches = decode_str(text)
    if matches or tpl is None:
        return ["template does not parse: " + "; ".join(str(m) for m in matches)]
    tpl = plain(tpl)
    params = tpl.get("Parameters", {})
    resources = tpl.get("Resources", {})
    outputs = tpl.get("Outputs", {})

    # Parameters and outputs the runbook and the app rely on.
    for p in sorted(REQUIRED_PARAMS - set(params)):
        problems.append("missing parameter " + p)
    for o in sorted(REQUIRED_OUTPUTS - set(outputs)):
        problems.append("missing output " + o)
    ext = params.get("ExternalId", {})
    if int(ext.get("MinLength", 0)) < 32:
        problems.append("ExternalId MinLength below 32")
    if str(ext.get("NoEcho")).lower() != "true":
        problems.append("ExternalId is not NoEcho")
    pattern = params.get("BrokerPrincipalArn", {}).get("AllowedPattern", "")
    acct = "0" * 12  # obviously not a real account id
    try:
        rx = re.compile(pattern)
        if rx.fullmatch("arn:aws:iam::%s:root" % acct) or rx.fullmatch("*"):
            problems.append("BrokerPrincipalArn accepts an account root or '*'")
        # Aegis (AKK-812): the trust principal is the exact broker USER ARN.
        if rx.fullmatch("arn:aws:iam::%s:role/platform-broker" % acct):
            problems.append("BrokerPrincipalArn accepts a role, not only the broker user")
        if rx.fullmatch("arn:aws:iam::%s:user/*" % acct):
            problems.append("BrokerPrincipalArn accepts a wildcard user")
        if not rx.fullmatch("arn:aws:iam::%s:user/platform-broker" % acct):
            problems.append("BrokerPrincipalArn rejects a plain IAM user ARN")
    except re.error:
        problems.append("BrokerPrincipalArn has no valid AllowedPattern")

    # Old versions expire within 7 days: the parameter cannot go higher.
    ncv = params.get("NoncurrentVersionDays", {})
    try:
        if not 1 <= int(ncv.get("MinValue", 0)) <= int(ncv.get("MaxValue", 10**6)) <= MAX_NONCURRENT_DAYS:
            problems.append("NoncurrentVersionDays not bounded to 1..%d" % MAX_NONCURRENT_DAYS)
        if not 1 <= int(ncv.get("Default", 0)) <= MAX_NONCURRENT_DAYS:
            problems.append("NoncurrentVersionDays default above %d" % MAX_NONCURRENT_DAYS)
    except (TypeError, ValueError):
        problems.append("NoncurrentVersionDays bounds are not numbers")

    # Region fixed to Frankfurt: a stack rule, and no other region named anywhere.
    region_rule = False
    for rule in tpl.get("Rules", {}).values():
        for a in rule.get("Assertions", []):
            eq = a.get("Assert", {}).get("Fn::Equals")
            if isinstance(eq, list) and {"Ref": "AWS::Region"} in eq and REGION in eq:
                region_rule = True
    if not region_rule:
        problems.append("no stack rule pinning AWS::Region to " + REGION)
    for s in walk_strings(tpl):
        for m in re.findall(r"\b[a-z]{2}-[a-z]+-[0-9]\b", s):
            if m != REGION:
                problems.append("other region named: " + m)
    if outputs.get("Region", {}).get("Value") != {"Ref": "AWS::Region"}:
        problems.append("output Region is not AWS::Region")

    # Only the bucket, its policy and one role; no users, keys or managed policies.
    for name, r in resources.items():
        if r.get("Type") not in ALLOWED_TYPES:
            problems.append("unexpected resource type %s (%s)" % (r.get("Type"), name))
    roles = [n for n, r in resources.items() if r.get("Type") == "AWS::IAM::Role"]
    if len(roles) != 1:
        problems.append("expected exactly one IAM role, found %d" % len(roles))

    # Every policy: no wildcard resource, no Allow of all actions, no Not*.
    for where, doc in policy_documents(resources):
        for st in as_list(doc.get("Statement")):
            for k in ("NotAction", "NotResource", "NotPrincipal"):
                if k in st:
                    problems.append("%s: uses %s" % (where, k))
            for r in as_list(st.get("Resource")):
                if isinstance(r, dict) and isinstance(r.get("Fn::Sub"), str):
                    r = r["Fn::Sub"]
                if r == "*" or (isinstance(r, str) and ("*" in r.split("/")[0])):
                    problems.append("%s: wildcard resource %r" % (where, r))
            acts = [str(a) for a in as_list(st.get("Action"))]
            if st.get("Effect") == "Allow":
                if any(a == "*" or a.endswith(":*") for a in acts):
                    problems.append("%s: Allow of all actions %s" % (where, acts))
                if st.get("Principal") in ("*", {"AWS": "*"}):
                    problems.append("%s: Allow to everyone" % where)

    # The role: trust = broker principal + ExternalId, permissions = private/* only.
    for name in roles:
        props = resources[name].get("Properties", {})
        if props.get("ManagedPolicyArns"):
            problems.append(name + ": has managed policies")
        try:
            if int(props.get("MaxSessionDuration", 0)) != MAX_SESSION_SECONDS:
                problems.append(name + ": MaxSessionDuration is not %d" % MAX_SESSION_SECONDS)
        except (TypeError, ValueError):
            problems.append(name + ": MaxSessionDuration is not a number")
        trust = as_list(props.get("AssumeRolePolicyDocument", {}).get("Statement"))
        if len(trust) != 1:
            problems.append(name + ": trust policy must have exactly one statement")
        for st in trust:
            if st.get("Effect") != "Allow":
                problems.append(name + ": trust statement is not Allow")
            if st.get("Principal") != {"AWS": {"Ref": "BrokerPrincipalArn"}}:
                problems.append(name + ": trust principal is not BrokerPrincipalArn")
            if as_list(st.get("Action")) != ["sts:AssumeRole"]:
                problems.append(name + ": trust allows more than sts:AssumeRole")
            want = {"StringEquals": {"sts:ExternalId": {"Ref": "ExternalId"}}}
            if st.get("Condition") != want:
                problems.append(name + ": trust has no exact sts:ExternalId condition")
        seen = set()
        for p in props.get("Policies", []):
            for st in as_list(p.get("PolicyDocument", {}).get("Statement")):
                if st.get("Effect") != "Allow":
                    continue
                acts = set(str(a) for a in as_list(st.get("Action")))
                seen |= acts
                extra = acts - ALLOWED_ROLE_ACTIONS
                if extra:
                    problems.append(name + ": actions beyond the design: %s" % sorted(extra))
                res = as_list(st.get("Resource"))
                if acts & OBJECT_ACTIONS and res != [PRIVATE_OBJECTS]:
                    problems.append(name + ": object actions not limited to private/*: %r" % res)
                if acts & OBJECT_ACTIONS and acts - OBJECT_ACTIONS:
                    problems.append(name + ": object and bucket actions mixed in one statement")
                if "s3:ListBucket" in acts:
                    if res != [BUCKET_ARN]:
                        problems.append(name + ": ListBucket on another resource: %r" % res)
                    prefixes = as_list(
                        (st.get("Condition") or {}).get("StringLike", {}).get("s3:prefix")
                    )
                    if not prefixes or any(not str(x).startswith("private/") for x in prefixes):
                        problems.append(name + ": ListBucket not limited to prefix private/")
        if seen != ALLOWED_ROLE_ACTIONS and not (seen - ALLOWED_ROLE_ACTIONS):
            problems.append(name + ": missing actions %s" % sorted(ALLOWED_ROLE_ACTIONS - seen))

    # The bucket.
    b = resources.get(BUCKET, {})
    bp = b.get("Properties", {})
    if b.get("DeletionPolicy") != "Retain":
        problems.append("bucket is not DeletionPolicy Retain")
    pab = bp.get("PublicAccessBlockConfiguration", {})
    for k in ("BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets"):
        if str(pab.get(k)).lower() != "true":
            problems.append("public access block: %s is not true" % k)
    sse = [
        r.get("ServerSideEncryptionByDefault", {}).get("SSEAlgorithm")
        for r in bp.get("BucketEncryption", {}).get("ServerSideEncryptionConfiguration", [])
    ]
    if sse != ["AES256"]:
        problems.append("default encryption is not SSE-S3 (AES256): %r" % sse)
    if bp.get("VersioningConfiguration", {}).get("Status") != "Enabled":
        problems.append("versioning is not enabled")
    owners = [r.get("ObjectOwnership") for r in bp.get("OwnershipControls", {}).get("Rules", [])]
    if owners != ["BucketOwnerEnforced"]:
        problems.append("ACLs not disabled (ObjectOwnership BucketOwnerEnforced)")
    cors = bp.get("CorsConfiguration", {}).get("CorsRules", [])
    if not cors:
        problems.append("no CORS rule")
    for rule in cors:
        if rule.get("AllowedOrigins") != [{"Fn::Sub": "https://${WebHost}"}]:
            problems.append("CORS origin is not exactly https://${WebHost}: %r" % rule.get("AllowedOrigins"))
        if set(rule.get("AllowedMethods", [])) - {"GET", "HEAD", "POST"}:
            problems.append("CORS allows methods beyond GET/HEAD/POST")
    rules = []
    for r in bp.get("LifecycleConfiguration", {}).get("Rules", []):
        if isinstance(r, dict) and "Fn::If" in r:
            rules += [x for x in r["Fn::If"][1:] if isinstance(x, dict) and "Ref" not in x]
        else:
            rules.append(r)
    if not any(
        r.get("Prefix") == "private/"
        and (r.get("NoncurrentVersionExpiration") or {}).get("NoncurrentDays")
        == {"Ref": "NoncurrentVersionDays"}
        for r in rules
    ):
        problems.append("no noncurrent-version expiry on private/ from NoncurrentVersionDays")
    if not any(
        r.get("Prefix") == "private/" and r.get("ExpirationInDays") == {"Ref": "RetentionDays"}
        for r in rules
    ):
        problems.append("no RetentionDays backstop on private/")

    # The bucket policy denies plain HTTP on the bucket and its objects.
    tls = False
    for where, doc in policy_documents(resources):
        if not where.endswith("PolicyDocument") or "AssumeRole" in where:
            continue
        for st in as_list(doc.get("Statement")):
            cond = st.get("Condition", {}).get("Bool", {})
            if (
                st.get("Effect") == "Deny"
                and str(cond.get("aws:SecureTransport")).lower() == "false"
                and BUCKET_ARN in as_list(st.get("Resource"))
                and {"Fn::Sub": "${" + BUCKET + ".Arn}/*"} in as_list(st.get("Resource"))
            ):
                tls = True
    if not tls:
        problems.append("bucket policy does not deny non-TLS access")
    return problems


# Known-bad edits of the real template. Each must make check() fail.
MUTATIONS = [
    ("role on whole bucket", '/private/*"\n', '/*"\n'),
    ("role on resource *", 'Resource: !Sub "${DocumentsBucket.Arn}/private/*"', 'Resource: "*"'),
    ("role gets s3:*", "- s3:DeleteObjectVersion", '- "s3:*"'),
    ("role gets an extra action", "- s3:DeleteObjectVersion", "- s3:PutBucketPolicy"),
    ("list without prefix", "- private/*\n", "- \"*\"\n"),
    ("region not fixed", "[!Ref \"AWS::Region\", eu-central-1]", "[!Ref \"AWS::Region\", eu-west-1]"),
    ("trust to everyone", "AWS: !Ref BrokerPrincipalArn", 'AWS: "*"'),
    ("trust without ExternalId", "sts:ExternalId: !Ref ExternalId", "aws:PrincipalType: User"),
    ("trust allows sts:*", "Action: sts:AssumeRole", 'Action: "sts:*"'),
    ("public policy allowed", "BlockPublicPolicy: true", "BlockPublicPolicy: false"),
    ("SSE-KMS instead of SSE-S3", "SSEAlgorithm: AES256", "SSEAlgorithm: aws:kms"),
    ("versioning suspended", "        Status: Enabled\n      CorsConfiguration", "        Status: Suspended\n      CorsConfiguration"),
    ("CORS any origin", '- !Sub "https://${WebHost}"', '- "*"'),
    ("no TLS deny", 'aws:SecureTransport: "false"', 'aws:SecureTransport: "true"'),
    ("bucket deleted with stack", "    DeletionPolicy: Retain\n", "    DeletionPolicy: Delete\n"),
    ("root broker accepted", ":user/[A-Za-z0-9+=,.@_/-]{1,512}$'", ":(user|role|root).*$'"),
    ("role as broker accepted", ":user/[A-Za-z0-9+=,.@_/-]{1,512}$'", ":(user|role)/[A-Za-z0-9+=,.@_/-]{1,512}$'"),
    ("wildcard broker user accepted", ":user/[A-Za-z0-9+=,.@_/-]{1,512}$'", ":user/[A-Za-z0-9+=,.@_/*-]{1,512}$'"),
    ("12-hour sessions", "MaxSessionDuration: 3600", "MaxSessionDuration: 43200"),
    ("old versions kept 30 days", "    MaxValue: 7\n", "    MaxValue: 30\n"),
    ("old versions fixed at 27 days", "NoncurrentDays: !Ref NoncurrentVersionDays", "NoncurrentDays: 27"),
    ("GetBucketLocation granted again", "                  - s3:DeleteObjectVersion\n", "                  - s3:DeleteObjectVersion\n                  - s3:GetBucketLocation\n"),
    ("ACLs enabled", "ObjectOwnership: BucketOwnerEnforced", "ObjectOwnership: ObjectWriter"),
    ("public ACLs ignored off", "IgnorePublicAcls: true", "IgnorePublicAcls: false"),
    ("TLS deny on bucket only", '              - !Sub "${DocumentsBucket.Arn}/*"\n            Condition:\n              Bool:', "            Condition:\n              Bool:"),
]


def main(argv):
    if len(argv) == 3 and argv[1] == "--mutations":
        text = open(argv[2]).read()
        failures = []
        for label, old, new in MUTATIONS:
            if text.count(old) != 1:
                failures.append("mutation %r: anchor found %d times" % (label, text.count(old)))
                continue
            if not check(text.replace(old, new)):
                failures.append("mutation %r was NOT rejected" % label)
        for f in failures:
            print(f)
        if not failures:
            print("%d known-bad variants rejected" % len(MUTATIONS))
        return 1 if failures else 0
    if len(argv) == 2:
        problems = check(open(argv[1]).read())
        for p in problems:
            print(p)
        return 1 if problems else 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
