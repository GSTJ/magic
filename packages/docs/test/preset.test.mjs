import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const packageRoot = join(import.meta.dirname, "..");

const core = await import(join(packageRoot, "dist", "index.js"));
const fumadocs = await import(join(packageRoot, "dist", "fumadocs.js"));
const mdx = await import(join(packageRoot, "dist", "mdx.js"));
const typescript = await import(join(packageRoot, "dist", "typescript.js"));

const site = core.defineMagicDocs({
  name: "React Native Magic Modal",
  description: "A declarative modal library for React Native.",
  siteUrl: "https://gstj.github.io/react-native-magic-modal/",
  repository: "https://github.com/GSTJ/react-native-magic-modal.git",
  packageName: "react-native-magic-modal",
});

describe("site contract", () => {
  it("normalizes canonical URLs and resolves defaults", () => {
    expect(site).toStrictEqual({
      name: "React Native Magic Modal",
      description: "A declarative modal library for React Native.",
      siteUrl: "https://gstj.github.io/react-native-magic-modal",
      repository: "https://github.com/GSTJ/react-native-magic-modal",
      packageName: "react-native-magic-modal",
      docsPath: "/",
      defaultBranch: "main",
    });
    expect(Object.isFrozen(site)).toBeTruthy();
  });

  it("fails early on links that would produce a broken deployment", () => {
    expect(() =>
      core.defineMagicDocs({
        name: "Package",
        description: "Description",
        siteUrl: "/relative",
        repository: "https://github.com/GSTJ/package",
      }),
    ).toThrow(/absolute HTTP/);
    expect(() =>
      core.defineMagicDocs({
        name: "Package",
        description: "Description",
        siteUrl: "https://example.com",
        repository: "https://gitlab.com/GSTJ/package",
      }),
    ).toThrow(/canonical github/);
    expect(() =>
      core.defineMagicDocs({
        name: "Package",
        description: "Description",
        siteUrl: "https://example.com",
        repository: "https://github.com/GSTJ/package",
        docsPath: "docs",
      }),
    ).toThrow(/must start with/);
  });
});

describe("public paths", () => {
  it("configures Next static export with basePath but no assetPrefix", () => {
    expect(core.createMagicDocsStaticExport(site)).toStrictEqual({
      output: "export",
      trailingSlash: true,
      images: { unoptimized: true },
      basePath: "/react-native-magic-modal",
    });
    expect("assetPrefix" in core.createMagicDocsStaticExport(site)).toBe(false);
  });

  it("prefixes fetch, Markdown, LLM, and canonical URLs exactly once", () => {
    const paths = core.createMagicDocsPublicPaths(site);

    expect(paths.basePath).toBe("/react-native-magic-modal");
    expect(paths.searchApi).toBe("/react-native-magic-modal/api/search");
    expect(paths.llms).toBe("/react-native-magic-modal/llms.txt");
    expect(paths.llmsFull).toBe("/react-native-magic-modal/llms-full.txt");
    expect(paths.markdown("/types/ModalProps")).toBe(
      "/react-native-magic-modal/types/ModalProps.md",
    );
    expect(
      paths.path("/react-native-magic-modal/api/search"),
      "prefixing must be idempotent",
    ).toBe("/react-native-magic-modal/api/search");
    expect(paths.url("/types/ModalProps")).toBe(
      "https://gstj.github.io/react-native-magic-modal/types/ModalProps",
    );
  });

  it("keeps root/custom-domain deployments unprefixed", () => {
    const custom = core.defineMagicDocs({
      name: "Package",
      description: "Description",
      siteUrl: "https://docs.example.com",
      repository: "https://github.com/GSTJ/package",
    });

    expect(core.magicDocsBasePath(custom)).toBe("");
    expect(core.magicDocsPath(custom, "/api/search")).toBe("/api/search");
    expect(core.magicDocsUrl(custom, "/")).toBe("https://docs.example.com");
    expect(core.createMagicDocsStaticExport(custom).basePath).toBe(undefined);
  });
});

describe("metadata and repository links", () => {
  it("uses explicit canonical and Open Graph URLs", () => {
    const metadata = core.createMagicDocsMetadata(site);

    expect(metadata.metadataBase.href).toBe("https://gstj.github.io/");
    expect(metadata.alternates.canonical).toBe(site.siteUrl);
    expect(metadata.openGraph.url).toBe(site.siteUrl);
    expect(metadata.twitter.card).toBe("summary_large_image");
  });

  it("builds encoded source and npm links", () => {
    expect(core.repositoryFileUrl(site, "content/docs/get started.mdx")).toBe(
      "https://github.com/GSTJ/react-native-magic-modal/blob/main/content/docs/get%20started.mdx",
    );
    expect(core.npmPackageUrl(site)).toBe(
      "https://www.npmjs.com/package/react-native-magic-modal",
    );
  });
});

describe("Fumadocs presets", () => {
  it("keeps discoverability controls on by default", () => {
    const layout = fumadocs.createMagicDocsLayout(site);

    expect(layout.githubUrl).toBe(site.repository);
    expect(layout.nav).toStrictEqual({
      title: site.name,
      url: "/",
      transparentMode: "top",
    });
    expect(layout.themeSwitch).toStrictEqual({ enabled: true });
    expect(layout.searchToggle).toStrictEqual({ enabled: true });
    expect(layout.links[0].text).toBe("npm");
    expect(layout.links[0].type).toBe("button");
  });

  it("ships one CSS entry with upstream preset and GSTJ tokens", () => {
    const css = readFileSync(join(packageRoot, "theme.css"), "utf8");

    expect(css).toMatch(/@import "fumadocs-ui\/css\/neutral\.css"/);
    expect(css).toMatch(/@import "fumadocs-ui\/css\/preset\.css"/);
    expect(css).toMatch(/--color-fd-primary:/);
    expect(css).toMatch(/#nd-sidebar/);
    expect(css).toMatch(/prefers-reduced-motion/);
  });

  it("adds the rich components and build-time TypeScript plugin", () => {
    const components = mdx.createMagicDocsMdxComponents();
    const typePreset = typescript.createMagicDocsTypeScript();

    for (const name of ["Accordion", "Files", "Steps", "Tabs", "TypeTable"]) {
      expect(typeof components[name], `${name} MDX component`).toBe("function");
    }
    expect(typeof typePreset.generator.generateTypeTable).toBe("function");
    expect(typeof typePreset.remarkPlugin[0]).toBe("function");
    expect(typePreset.remarkPlugin[1].generator).toBe(typePreset.generator);
  });
});
