const MAX_VERSION_COMPONENT = 65535;
const VALID_COMPONENT = /^(?:0|[1-9]\d*)$/;

function parseVersionTag(tag) {
  if (typeof tag !== 'string') return null;
  const trimmed = tag.trim();
  const match = /^v?(\d+(?:\.\d+){0,3})$/.exec(trimmed);
  if (!match) return null;

  const rawParts = match[1].split('.');
  if (
    rawParts.some(
      (part) => !VALID_COMPONENT.test(part) || Number(part) > MAX_VERSION_COMPONENT,
    )
  ) {
    return null;
  }

  return { numeric: match[1], parts: rawParts.map(Number) };
}

export function deriveExtensionVersion({
  exactTag,
  description,
  sha,
  commitCount,
}) {
  if (exactTag) {
    const parsed = parseVersionTag(exactTag);
    if (!parsed) {
      throw new Error(
        `Tag ${exactTag} is not a valid extension version tag (use v1.2.3)`,
      );
    }
    return { version: parsed.numeric, versionName: exactTag.trim() };
  }

  if (description) {
    const match = /^(.+)-(\d+)-g([0-9a-fA-F]+)$/.exec(description.trim());
    if (match) {
      const base = parseVersionTag(match[1]);
      const distance = Number(match[2]);
      if (base && Number.isSafeInteger(distance) && distance > 0) {
        const parts = [...base.parts];
        if (parts.length < 4) {
          parts.push(distance);
        } else {
          parts[3] += distance;
        }
        if (parts.some((part) => part > MAX_VERSION_COMPONENT)) {
          throw new Error(
            `Version derived from ${description} exceeds the browser version component limit`,
          );
        }
        return {
          version: parts.join('.'),
          versionName: sha || match[3],
        };
      }
    }
  }

  if (
    !Number.isSafeInteger(commitCount) ||
    commitCount < 1 ||
    commitCount > MAX_VERSION_COMPONENT
  ) {
    throw new Error(
      'Could not derive an extension version from git tags or commit history',
    );
  }

  return {
    version: `0.0.0.${commitCount}`,
    versionName: sha,
  };
}
