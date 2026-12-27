// Colour themes, on Catppuccin (MIT). A DUCKMUX_THEME_COMMAND gets their names.
//
// css: page colours by role, not by Catppuccin name. --crust is the page and
// terminal background, --mantle the dock, --base sheets and inputs, the
// surfaces controls; text on accent buttons uses --crust.
// eslint-disable-next-line no-unused-vars
const THEMES = {
  "mocha": {
    "label": "Mocha",
    "kind": "dark",
    "css": {
      "crust": "#11111b",
      "mantle": "#181825",
      "base": "#1e1e2e",
      "surface0": "#313244",
      "surface1": "#45475a",
      "overlay0": "#6c7086",
      "text": "#cdd6f4",
      "subtext": "#a6adc8",
      "blue": "#89b4fa",
      "green": "#a6e3a1",
      "peach": "#fab387",
      "red": "#f38ba8",
      "yellow": "#f9e2af",
      "shadow": "#0008"
    },
    "xterm": {
      "background": "#11111b",
      "foreground": "#cdd6f4",
      "cursor": "#f5e0dc",
      "cursorAccent": "#11111b",
      "selectionBackground": "#585b7080",
      "black": "#45475a",
      "red": "#f38ba8",
      "green": "#a6e3a1",
      "yellow": "#f9e2af",
      "blue": "#89b4fa",
      "magenta": "#f5c2e7",
      "cyan": "#94e2d5",
      "white": "#a6adc8",
      "brightBlack": "#585b70",
      "brightRed": "#f37799",
      "brightGreen": "#89d88b",
      "brightYellow": "#ebd391",
      "brightBlue": "#74a8fc",
      "brightMagenta": "#f2aede",
      "brightCyan": "#6bd7ca",
      "brightWhite": "#bac2de"
    },
    "chart": [
      "#338ced",
      "#e76624",
      "#00a888",
      "#d28e05",
      "#e24d8b",
      "#6c7086"
    ]
  },
  "latte": {
    "label": "Latte",
    "kind": "light",
    "css": {
      "crust": "#eff1f5",
      "mantle": "#e6e9ef",
      "base": "#f8f9fb",
      "surface0": "#ccd0da",
      "surface1": "#bcc0cc",
      "overlay0": "#646677",
      "text": "#4c4f69",
      "subtext": "#646677",
      "blue": "#135bea",
      "green": "#1e7700",
      "peach": "#b34300",
      "red": "#ce0536",
      "yellow": "#945a00",
      "shadow": "#4c4f6940"
    },
    "xterm": {
      "background": "#eff1f5",
      "foreground": "#4c4f69",
      "cursor": "#ac5428",
      "cursorAccent": "#eff1f5",
      "selectionBackground": "#bcc0cc80",
      "black": "#5c5f77",
      "red": "#ce0536",
      "green": "#1e7700",
      "yellow": "#945a00",
      "blue": "#135bea",
      "magenta": "#aa3b8f",
      "cyan": "#007378",
      "white": "#acb0be",
      "brightBlack": "#646677",
      "brightRed": "#d71a3d",
      "brightGreen": "#207f00",
      "brightYellow": "#9d6100",
      "brightBlue": "#1b64f2",
      "brightMagenta": "#b24297",
      "brightCyan": "#007b81",
      "brightWhite": "#bcc0cc"
    },
    "chart": [
      "#257de0",
      "#f47230",
      "#00b894",
      "#f2a600",
      "#ee7fac",
      "#9ca0b0"
    ]
  }
};
const DEFAULT_THEME = "mocha";
