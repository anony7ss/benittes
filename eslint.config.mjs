import tseslint from "typescript-eslint";

export default [
  { ignores: [".next/**", "out/**", "dist/**", ".vercel/**", "node_modules/**", "bot-whatsapp/**", "exports/**", "multinent/**"] },
  ...tseslint.configs.recommended,
];
