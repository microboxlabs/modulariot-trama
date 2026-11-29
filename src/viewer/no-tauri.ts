// The web viewer has no native side; any Tauri import resolves here and fails when called.
const unavailable = () => Promise.reject(new Error("No disponible en el visor web."));
export const invoke = unavailable;
export const listen = unavailable;
export const getCurrentWindow = () => {
  throw new Error("No disponible en el visor web.");
};
export const openUrl = unavailable;
export const fetch = unavailable;
export default {};
