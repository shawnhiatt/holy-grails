import { describe, expect, it } from "vitest";
import { entryScriptFromHtml, isNewerBuildDeployed, isStaleBuildError } from "./stale-build";

describe("isStaleBuildError", () => {
  it("catches a Convex function the deployment no longer publishes", () => {
    expect(
      isStaleBuildError(
        new Error(
          "[CONVEX Q(users:getLatestUser)] Server Error: Could not find public function for 'users:getLatestUser'. Did you forget to run `npx convex dev` or `npx convex deploy`?"
        )
      )
    ).toBe(true);
  });

  it("catches an argument validator that has moved on", () => {
    expect(
      isStaleBuildError(
        new Error("ArgumentValidationError: Object contains extra field `formatScope` that is not in the validator.")
      )
    ).toBe(true);
    expect(
      isStaleBuildError(new Error("Object is missing the required field `sessionToken`."))
    ).toBe(true);
  });

  it("catches a lazy chunk missing from the current deploy", () => {
    expect(
      isStaleBuildError(new Error("Failed to fetch dynamically imported module: /assets/reports-screen-a1b2c3.js"))
    ).toBe(true);
    expect(
      isStaleBuildError(new TypeError("Importing a module script failed."))
    ).toBe(true);
  });

  it("matches regardless of case", () => {
    expect(isStaleBuildError(new Error("COULD NOT FIND PUBLIC FUNCTION for 'x:y'"))).toBe(true);
  });

  it("reads a plain string and a message-bearing object", () => {
    expect(isStaleBuildError("Could not find public function for 'a:b'")).toBe(true);
    expect(isStaleBuildError({ message: "ArgumentValidationError: bad" })).toBe(true);
  });

  it("matches on the stack when the message alone is bare", () => {
    const err = new Error("Server Error");
    err.stack = "Server Error\n  at ConvexError: Could not find public function for 'x:y'";
    expect(isStaleBuildError(err)).toBe(true);
  });

  // A false positive costs a needless reload, so ordinary app bugs and the
  // errors a flaky network produces must fall through to the normal boundary.
  it("ignores errors that a reload would not fix", () => {
    expect(isStaleBuildError(new Error("Cannot read properties of undefined (reading 'title')"))).toBe(false);
    expect(isStaleBuildError(new Error("Unauthorized"))).toBe(false);
    expect(isStaleBuildError(new Error("Server Error"))).toBe(false);
    expect(isStaleBuildError(new Error("Failed to fetch"))).toBe(false);
    expect(isStaleBuildError(new Error("Rendered fewer hooks than expected"))).toBe(false);
  });

  it("ignores values that carry no message", () => {
    expect(isStaleBuildError(null)).toBe(false);
    expect(isStaleBuildError(undefined)).toBe(false);
    expect(isStaleBuildError(42)).toBe(false);
    expect(isStaleBuildError({})).toBe(false);
    expect(isStaleBuildError({ message: 404 })).toBe(false);
  });
});

const OLD_HTML = `<!DOCTYPE html><html><head>
  <script type="module" crossorigin src="/assets/index-BIZXuEBI.js"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-a1.css">
</head><body><div id="root"></div></body></html>`;
const NEW_HTML = OLD_HTML.replace("index-BIZXuEBI.js", "index-CbgB5mWX.js");

describe("entryScriptFromHtml", () => {
  it("reads Vite's entry script tag", () => {
    expect(entryScriptFromHtml(OLD_HTML)).toBe("/assets/index-BIZXuEBI.js");
  });

  it("skips classic scripts and takes the first module script", () => {
    const html = `<script src="/analytics.js"></script><script src='/assets/index-X.js' type='module'></script>`;
    expect(entryScriptFromHtml(html)).toBe("/assets/index-X.js");
  });

  it("returns null when there is no module script", () => {
    expect(entryScriptFromHtml("<html><body>Not found</body></html>")).toBeNull();
    expect(entryScriptFromHtml(`<script type="module">inline()</script>`)).toBeNull();
  });
});

describe("isNewerBuildDeployed", () => {
  const running = () => "/assets/index-BIZXuEBI.js";

  // The 2026-12-10 case: prod redacted "Could not find public function" to
  // "Server Error", so only the deploy itself can say this tab is behind.
  it("is true when the live index.html points at a different entry script", async () => {
    expect(await isNewerBuildDeployed({ runningEntry: running, fetchHtml: async () => NEW_HTML })).toBe(true);
  });

  it("compares paths, so an absolute src for the same file is not a new build", async () => {
    expect(
      await isNewerBuildDeployed({
        runningEntry: () => "https://www.holygrails.app/assets/index-BIZXuEBI.js",
        fetchHtml: async () => OLD_HTML,
      })
    ).toBe(false);
  });

  // A real server error on the current build must still reach the trace.
  it("is false when the running build is the live one", async () => {
    expect(await isNewerBuildDeployed({ runningEntry: running, fetchHtml: async () => OLD_HTML })).toBe(false);
  });

  it("is false when the check itself cannot answer", async () => {
    const offline = async () => { throw new TypeError("Failed to fetch"); };
    expect(await isNewerBuildDeployed({ runningEntry: running, fetchHtml: offline })).toBe(false);
    expect(await isNewerBuildDeployed({ runningEntry: running, fetchHtml: async () => "<html></html>" })).toBe(false);
    expect(await isNewerBuildDeployed({ runningEntry: () => null, fetchHtml: async () => NEW_HTML })).toBe(false);
  });

  it("defaults to false outside a browser", async () => {
    expect(await isNewerBuildDeployed({ fetchHtml: async () => NEW_HTML })).toBe(false);
  });
});
