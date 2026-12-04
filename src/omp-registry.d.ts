/** omp's settings registry, as an extension reaches it inside omp (omp's loader resolves the path). */
declare module "@oh-my-pi/pi-coding-agent/config/registry" {
	export function lookup(id: string): import("./autostart.ts").SettingHandle | undefined;
}
