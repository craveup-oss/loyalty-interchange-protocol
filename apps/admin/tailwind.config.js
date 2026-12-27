import containerQueries from "@tailwindcss/container-queries";

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{html,js,jsx,ts,tsx}"],
  theme: {
    extend: {
      padding: {
        "safe-bottom": "env(safe-area-inset-bottom)"
      },
      transitionProperty: {
        width: "width"
      }
    }
  },
  plugins: [containerQueries]
};
