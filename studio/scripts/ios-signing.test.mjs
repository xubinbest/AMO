import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { studio } from "./amo-tools.mjs";

// Check the shared defaults even on machines without Xcode. Never read a developer's local settings.
const ios = join(studio, "mobile", "iosApp");
const config = readFileSync(join(ios, "Config.xcconfig"), "utf8");
const project = readFileSync(join(ios, "iosApp.xcodeproj", "project.pbxproj"), "utf8");

describe("iPhone 个人安装", () => {
  it("uses automatic development signing without a shared account or provisioning profile", () => {
    expect(config).toMatch(/^CODE_SIGN_STYLE\s*=\s*Automatic\s*$/m);
    expect(config).toMatch(/^CODE_SIGN_IDENTITY\[sdk=iphoneos\*\]\s*=\s*Apple Development\s*$/m);
    expect(config).not.toMatch(/^\s*DEVELOPMENT_TEAM\s*=/m);
    expect(config + project).not.toMatch(/PROVISIONING_PROFILE(?:_SPECIFIER)?\s*(?:\[|=)|CODE_SIGN_STYLE\s*=\s*Manual|Apple Distribution/);
  });

  it("takes local settings from an ignored file and gives each account its own app identifier", () => {
    expect(config).toContain('#include? "Personal.xcconfig"');
    expect(readFileSync(join(ios, "..", ".gitignore"), "utf8").split(/\r?\n/)).toContain("/iosApp/Personal.xcconfig");
    expect(config).toMatch(/^PRODUCT_BUNDLE_IDENTIFIER\s*=\s*[a-z0-9.-]+\$\(DEVELOPMENT_TEAM:lower\)\s*$/m);
    expect(project.match(/baseConfigurationReference = [^;]*Config\.xcconfig/g)).toHaveLength(2);
  });
});
