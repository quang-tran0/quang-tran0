#!/usr/bin/env node

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const API_VERSION = "2022-11-28";
const USER_AGENT = "quang-tran0-profile-metrics";

const PILL_SPECS = {
  followers: {
    label: "Followers",
    title: "GitHub followers",
    color: "#188BD2",
    labelWidth: 60,
    iconPath:
      "M16 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM8 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm8 1c-2.67 0-8 1.34-8 4v3h16v-3c0-2.66-5.33-4-8-4ZM8 14c-3.11 0-8 1.56-8 4v2h6v-3c0-1.13.44-2.1 1.18-2.9A7.66 7.66 0 0 1 8 14Z",
  },
  stars: {
    label: "Stars",
    title: "Stars earned across public repositories",
    color: "#0A2E97",
    labelWidth: 32,
    iconPath:
      "m12 1.7 3.1 6.28 6.93 1.01-5.02 4.89 1.19 6.9L12 17.52l-6.2 3.26 1.19-6.9-5.02-4.89 6.93-1.01L12 1.7Z",
  },
};

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function formatCompact(value) {
  requireNonNegativeInteger(value, "Metric value");
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function sumStars(repositories, owner) {
  const normalizedOwner = owner.toLowerCase();
  return repositories
    .filter(
      (repository) =>
        !repository.fork &&
        repository.owner?.login?.toLowerCase() === normalizedOwner,
    )
    .reduce(
      (total, repository) =>
        total +
        requireNonNegativeInteger(
          repository.stargazers_count,
          `${repository.name ?? "Repository"} stars`,
        ),
      0,
    );
}

function metricPillSvg(kind, value) {
  const spec = PILL_SPECS[kind];
  if (!spec) throw new Error(`Unknown pill kind: ${kind}`);

  const displayValue = formatCompact(value);
  const capsuleWidth = Math.max(30, displayValue.length * 7 + 12);
  const capsuleX = 39 + spec.labelWidth + 8;
  const width = capsuleX + capsuleWidth + 9;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="40" viewBox="0 0 ${width} 40" role="img" aria-labelledby="title">
  <title id="title">${escapeXml(spec.title)}: ${escapeXml(value)}</title>
  <rect width="${width}" height="40" rx="20" fill="${spec.color}" />
  <path fill="#FFFFFF" transform="translate(14 11) scale(.75)" d="${spec.iconPath}" />
  <text x="39" y="20" fill="#FFFFFF" dominant-baseline="middle" font-family="Arial, sans-serif" font-size="14" font-weight="600">${escapeXml(spec.label)}</text>
  <rect x="${capsuleX}" y="7" width="${capsuleWidth}" height="26" rx="13" fill="#000000" fill-opacity=".16" />
  <text x="${capsuleX + capsuleWidth / 2}" y="20" fill="#FFFFFF" dominant-baseline="middle" text-anchor="middle" font-family="Arial, sans-serif" font-size="12" font-weight="600">${escapeXml(displayValue)}</text>
</svg>
`;
}

async function requestJson(url, token, label, options = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": API_VERSION,
    ...options.headers,
  };

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let retryDelay = 500 * 2 ** (attempt - 1);
    try {
      const response = await fetch(url, { ...options, headers });
      if (response.ok) return await response.json();

      const retryAfterHeader = response.headers.get("retry-after");
      const rateLimitResetHeader = response.headers.get("x-ratelimit-reset");
      const retryAfter =
        retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
      const rateLimitReset =
        rateLimitResetHeader === null
          ? Number.NaN
          : Number(rateLimitResetHeader);
      const isRateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            Number.isFinite(retryAfter)));

      if (isRateLimited && Number.isFinite(retryAfter)) {
        retryDelay = Math.min(Math.max(retryAfter * 1000, 0), 60_000);
      } else if (isRateLimited && Number.isFinite(rateLimitReset)) {
        retryDelay = Math.min(
          Math.max(rateLimitReset * 1000 - Date.now() + 1000, 0),
          60_000,
        );
      }

      if (response.status < 500 && !isRateLimited) {
        throw new Error(`${label} returned HTTP ${response.status}`);
      }
      if (attempt === 3) {
        throw new Error(`${label} returned HTTP ${response.status} after 3 attempts`);
      }
    } catch (error) {
      if (attempt === 3 || /returned HTTP 4\d\d/.test(error.message)) {
        throw error;
      }
    }
    await delay(retryDelay);
  }

  throw new Error(`${label} request failed`);
}

async function fetchOwnedRepositories(owner, token) {
  const repositories = [];
  for (let page = 1; page <= 20; page += 1) {
    const url = `https://api.github.com/users/${encodeURIComponent(owner)}/repos?type=owner&sort=updated&per_page=100&page=${page}`;
    const currentPage = await requestJson(url, token, "Repositories");
    if (!Array.isArray(currentPage)) {
      throw new Error("Repositories response was not an array");
    }
    repositories.push(...currentPage);
    if (currentPage.length < 100) return repositories;
  }
  throw new Error("Repository pagination exceeded 2,000 repositories");
}

async function fetchProfile(owner, token) {
  const query = `
    query ProfileMetrics($login: String!) {
      user(login: $login) {
        login
        followers { totalCount }
      }
    }
  `;
  const response = await requestJson(
    "https://api.github.com/graphql",
    token,
    "Profile data",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { login: owner } }),
    },
  );
  if (response.errors?.length) {
    throw new Error("Profile data returned GraphQL errors");
  }
  if (!response.data?.user) throw new Error(`GitHub user ${owner} was not found`);
  return response.data.user;
}

async function generate(outputDirectory) {
  const githubToken = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_REPOSITORY_OWNER;

  if (!githubToken) throw new Error("GITHUB_TOKEN is required");
  if (!owner) throw new Error("GITHUB_REPOSITORY_OWNER is required");

  const [profile, repositories] = await Promise.all([
    fetchProfile(owner, githubToken),
    fetchOwnedRepositories(owner, githubToken),
  ]);

  const followers = requireNonNegativeInteger(
    profile.followers.totalCount,
    "Followers",
  );
  const stars = sumStars(repositories, owner);

  const outputPath = resolve(outputDirectory);
  await mkdir(outputPath, { recursive: true });
  const assets = {
    "followers-pill.svg": metricPillSvg("followers", followers),
    "stars-pill.svg": metricPillSvg("stars", stars),
  };
  await Promise.all(
    Object.entries(assets).map(([name, contents]) =>
      writeFile(resolve(outputPath, name), contents, "utf8"),
    ),
  );

  console.log(
    `Generated metrics for ${profile.login}: ${stars} stars, ${followers} followers`,
  );
}

async function selfTest() {
  const repositories = [
    { name: "one", fork: false, stargazers_count: 3, owner: { login: "Quang-Tran0" } },
    { name: "fork", fork: true, stargazers_count: 99, owner: { login: "quang-tran0" } },
    { name: "two", fork: false, stargazers_count: 4, owner: { login: "quang-tran0" } },
    { name: "other", fork: false, stargazers_count: 8, owner: { login: "someone-else" } },
  ];
  assert.equal(sumStars(repositories, "quang-tran0"), 7);
  assert.equal(escapeXml(`RTL & <verification> "lab"`), "RTL &amp; &lt;verification&gt; &quot;lab&quot;");
  assert.equal(formatCompact(1234), "1.2K");
  assert.equal(formatCompact(999_999), "1M");

  const pill = metricPillSvg("followers", 42);
  assert.match(pill, /height="40"/);
  assert.match(pill, /Followers/);
  assert.match(pill, /GitHub followers: 42/);

  const originalFetch = globalThis.fetch;
  let attempts = 0;
  try {
    globalThis.fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("rate limited", {
          status: 403,
          headers: {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000)),
          },
        });
      }
      return Response.json({ ok: true });
    };
    assert.deepEqual(
      await requestJson("https://api.github.test", "token", "Test request"),
      { ok: true },
    );
    assert.equal(attempts, 2);

  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log("Self-test passed");
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) {
  await selfTest();
} else {
  const outputIndex = args.indexOf("--output-dir");
  if (outputIndex === -1 || !args[outputIndex + 1]) {
    throw new Error("Usage: generate-profile-metrics.mjs --output-dir <directory>");
  }
  await generate(args[outputIndex + 1]);
}
