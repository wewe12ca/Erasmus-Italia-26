import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Cliente React + Tailwind. El servidor vive en api/actions.ts (función
// serverless de Vercel) y server/; Vite solo construye el cliente.
export default defineConfig({
  plugins: [react(), tailwindcss()],
});
