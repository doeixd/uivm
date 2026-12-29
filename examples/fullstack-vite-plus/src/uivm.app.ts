/**
 * Dedicated side-effect-free UIVM application declaration entry for static analysis
 * (`@doeixd/uivm/compiler`), Vite virtual modules, and CLI inspection.
 *
 * Safe to inspect without booting SQLite, HTTP servers, DOM, or transports.
 */
export * from "./shared/tables.js";
export * from "./shared/fragments.js";
export * from "./shared/views.js";
export * from "./shared/actions.js";
export * from "./shared/routes.js";
