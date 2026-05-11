import { describe, test, after } from "node:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverAgents } from "../../src/agents/agents.ts";
import { resolveSkillPath, clearSkillCache } from "../../src/agents/skills.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function withTempHome<T>(fn: (homeDir: string) => T): T {
	const homeDir = makeTempDir("pi-path-resolution-home-");
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	try {
		return fn(homeDir);
	} finally {
		clearSkillCache();
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
	}
}

after(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("Path resolution for skills and standard agent dirs", () => {
	test("should resolve skills in .agents/skills", () => {
		const cwdDir = makeTempDir("pi-path-resolution-cwd-");
		const skillsDir = path.join(cwdDir, ".agents", "skills");
		fs.mkdirSync(skillsDir, { recursive: true });
		fs.writeFileSync(path.join(skillsDir, "test-skill-1.md"), "---\nname: test-skill-1\ndescription: test desc\n---\nSkill content");

		clearSkillCache();
		const resolved = resolveSkillPath("test-skill-1", cwdDir);
		assert.ok(resolved);
		assert.strictEqual(resolved?.path, path.join(skillsDir, "test-skill-1.md"));
	});

	test("should resolve skills in ~/.agents/skills", () => {
		withTempHome((homeDir) => {
			const cwdDir = makeTempDir("pi-path-resolution-cwd-");
			const userSkillsDir = path.join(homeDir, ".agents", "skills");
			fs.mkdirSync(userSkillsDir, { recursive: true });
			fs.writeFileSync(path.join(userSkillsDir, "test-skill-2.md"), "---\nname: test-skill-2\ndescription: test desc\n---\nSkill content");

			clearSkillCache();
			const resolved = resolveSkillPath("test-skill-2", cwdDir);
			assert.ok(resolved);
			assert.strictEqual(resolved?.path, path.join(userSkillsDir, "test-skill-2.md"));
		});
	});

	test("should resolve project agents only from .pi/agents", () => {
		const cwdDir = makeTempDir("pi-path-resolution-cwd-");
		const legacyDir = path.join(cwdDir, ".agents");
		const agentsDir = path.join(cwdDir, ".pi", "agents");
		fs.mkdirSync(path.join(cwdDir, ".agents", "skills"), { recursive: true });
		fs.mkdirSync(legacyDir, { recursive: true });
		fs.mkdirSync(agentsDir, { recursive: true });
		fs.writeFileSync(
			path.join(legacyDir, "test-agent-legacy.md"),
			"---\nname: test-agent-legacy\ndescription: Legacy agent\n---\nLegacy content"
		);
		fs.writeFileSync(
			path.join(agentsDir, "test-agent-1.md"),
			"---\nname: test-agent-1\ndescription: Test agent\n---\nAgent content"
		);

		const result = discoverAgents(cwdDir, "project");
		const legacyAgent = result.agents.find((a) => a.name === "test-agent-legacy");
		const agent = result.agents.find((a) => a.name === "test-agent-1");
		assert.equal(legacyAgent, undefined);
		assert.ok(agent);
		assert.strictEqual(agent?.filePath, path.join(agentsDir, "test-agent-1.md"));
	});

	test("should not resolve agents in ~/.agents", () => {
		withTempHome((homeDir) => {
			const cwdDir = makeTempDir("pi-path-resolution-cwd-");
			const userAgentsDir = path.join(homeDir, ".agents");
			fs.mkdirSync(userAgentsDir, { recursive: true });
			fs.writeFileSync(
				path.join(userAgentsDir, "test-agent-2.md"),
				"---\nname: test-agent-2\ndescription: Test agent\n---\nAgent content"
			);

			const result = discoverAgents(cwdDir, "user");
			const agent = result.agents.find((a) => a.name === "test-agent-2");
			assert.equal(agent, undefined);
		});
	});
});
