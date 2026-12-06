/* oxlint-disable import/no-unassigned-import -- Install globals before app modules evaluate. */
// Runtime globals every GPUI entry needs before app modules evaluate. The app
// entry and the native regression fixtures both start here, so a fixture runs
// on the same globals the shipped app does.
import "./adapters/intl";
import "./adapters/text-encoding";
import "./adapters/web-globals";
import "../src/polyfills/install-early";
