// Chrome-consistent UA + Client Hints metadata for the Chromium version Electron ships.
// GREASE brand generation mirrors Chromium's user_agent_utils (seeded by major version).

export interface BrandVersion { brand: string; version: string }

const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];
const ORDERS3 = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

function greaseBrand(seed: number, full: boolean): BrandVersion {
  const brand = `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A${GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]}Brand`;
  const major = GREASE_VERSIONS[seed % GREASE_VERSIONS.length];
  return { brand, version: full ? `${major}.0.0.0` : major };
}

export function brandList(chromeFull: string, full: boolean): BrandVersion[] {
  const major = Number(chromeFull.split('.')[0]);
  const v = full ? chromeFull : String(major);
  const order = ORDERS3[major % ORDERS3.length];
  const out: BrandVersion[] = new Array(3);
  out[order[0]] = greaseBrand(major, full);
  out[order[1]] = { brand: 'Chromium', version: v };
  out[order[2]] = { brand: 'Google Chrome', version: v };
  return out;
}

export interface UAProfile {
  userAgent: string;
  acceptLanguage: string;
  platform: string;
  userAgentMetadata: {
    brands: BrandVersion[];
    fullVersionList: BrandVersion[];
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    model: string;
    mobile: boolean;
    bitness: string;
    wow64: boolean;
  };
}

export function chromeProfile(chromeFull: string, macosVersion: string): UAProfile {
  const major = chromeFull.split('.')[0];
  return {
    // Real Chrome freezes the UA string: macOS 10_15_7 and minor version 0.0.0.
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    acceptLanguage: 'zh-CN,zh,en',
    platform: 'MacIntel',
    userAgentMetadata: {
      brands: brandList(chromeFull, false),
      fullVersionList: brandList(chromeFull, true),
      fullVersion: chromeFull,
      platform: 'macOS',
      platformVersion: macosVersion,
      architecture: 'arm',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}
