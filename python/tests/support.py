import asyncio
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "src"))


def fixture(name):
    return json.loads((ROOT / "fixtures" / (name + ".json")).read_text(encoding="utf-8"))


async def read_turn(iterator):
    events = []
    while True:
        event = await asyncio.wait_for(anext(iterator), 5)
        events.append(validate_event(event))
        if event["type"] in ("turn_completed", "error"):
            return events


def schema(name):
    return json.loads((ROOT / "schemas" / (name + ".schema.json")).read_text(encoding="utf-8"))


def validate(value, root):
    """Evaluate the exact keyword subset used by the repository's four local schemas."""
    import re

    def check(v, rule):
        known = {"$schema", "$id", "$defs", "title", "description", "$ref", "type", "const", "enum",
                 "minimum", "maximum", "pattern", "minLength", "items", "uniqueItems", "required",
                 "properties", "additionalProperties", "unevaluatedProperties", "oneOf"}
        if set(rule) - known:
            raise ValueError(f"Unsupported schema keyword {set(rule) - known}")
        if "$ref" in rule:
            target = root
            for key in rule["$ref"].removeprefix("#/").split("/"):
                target = target[key]
            return check(v, target)
        if "type" in rule:
            types = {"number": (int, float), "integer": (int,), "string": (str,), "array": (list,),
                     "boolean": (bool,), "object": (dict,)}
            if type(v) not in types[rule["type"]]:
                raise AssertionError((v, rule))
        if ("const" in rule and v != rule["const"]) or ("enum" in rule and v not in rule["enum"]):
            raise AssertionError((v, rule))
        if type(v) in (int, float) and not rule.get("minimum", v) <= v <= rule.get("maximum", v):
            raise AssertionError((v, rule))
        if isinstance(v, str) and (len(v) < rule.get("minLength", 0) or not re.search(rule.get("pattern", ""), v)):
            raise AssertionError((v, rule))
        if isinstance(v, list):
            if rule.get("uniqueItems") and any(item in v[:i] for i, item in enumerate(v)):
                raise AssertionError((v, rule))
            for item in v:
                check(item, rule.get("items", {}))
        evaluated = set()
        if isinstance(v, dict):
            if set(rule.get("required", [])) - v.keys():
                raise AssertionError((v, rule))
            properties = rule.get("properties", {})
            for k, item in v.items():
                if k in properties:
                    check(item, properties[k])
                    evaluated.add(k)
                elif "additionalProperties" in rule:
                    if rule["additionalProperties"] is False:
                        raise AssertionError((k, rule))
                    check(item, rule["additionalProperties"])
                    evaluated.add(k)
        if "oneOf" in rule:
            matches = []
            for branch in rule["oneOf"]:
                try:
                    matches.append(check(v, branch))
                except AssertionError:
                    pass
            if len(matches) != 1:
                raise AssertionError(f"No unique branch for {v}")
            evaluated.update(matches[0])
        if rule.get("unevaluatedProperties") is False and v.keys() - evaluated:
            raise AssertionError((v.keys() - evaluated, v))
        return evaluated

    check(value, root)


_EVENT = schema("agent-event")


def validate_event(event):
    validate(event, _EVENT)
    return event
