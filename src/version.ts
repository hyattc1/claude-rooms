// The build replaces __ROOMS_VERSION__ with the version in plugin.json.
// Running the TypeScript sources directly (tests) leaves it undefined.
declare const __ROOMS_VERSION__: string | undefined;

export const VERSION: string = typeof __ROOMS_VERSION__ === "string" ? __ROOMS_VERSION__ : "0.0.0-dev";
