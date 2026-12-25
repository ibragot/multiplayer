// Colour themes for the workspace. Loaded as a classic script in <head> so the
// right colours are on the page before anything is painted.
//
// The palettes are T3 Code's built-in themes (light and dark), so matching a
// teammate's T3 Code only needs the theme id. Custom T3 themes arrive with
// their own colours, see src/t3-theme.ts.
(() => {
  const THEMES = [
    { id: "t3-code", label: "T3 Code",
      light: {"canvas": "#fcfcfc", "toolbar": "#fcfcfc", "toolbarForeground": "#27272a", "toolbarBorder": "#e4e4e7", "surface": "#ffffff", "surfaceRaised": "#fcfcfc", "surfaceOverlay": "#ffffff", "text": "#27272a", "textMuted": "#71717b", "border": "#e4e4e7", "input": "#d4d4d8", "focus": "#1b4ed8", "accent": "#1b4ed8", "accentForeground": "#ffffff", "secondary": "#fafafa", "secondaryForeground": "#27272a", "placeholder": "#71717b", "error": "#fb2c36", "errorForeground": "#c10007", "errorSurface": "#fcebec", "warning": "#fe9a00", "warningForeground": "#bb4d00", "warningSurface": "#fcf4e8", "accentSurface": "#f4f4f5", "accentSurfaceForeground": "#18181b", "messageSurface": "#ebebed", "messageForeground": "#27272a", "messageAction": "#1b4ed8", "messageActionForeground": "#ffffff", "messageActionHover": "#3160db", "codeBackground": "#ffffff", "codeForeground": "#27272a", "sidebar": "#fafafa", "sidebarForeground": "#27272a", "sidebarMutedForeground": "#71717b", "sidebarRowHover": "#fcfcfc", "sidebarRowActive": "#ffffff", "sidebarRowSelected": "#ffffff", "sidebarBorder": "#e4e4e7"},
      dark: {"canvas": "#000000", "toolbar": "#0a0a0a", "toolbarForeground": "#f5f5f5", "toolbarBorder": "#191919", "surface": "#111111", "surfaceRaised": "#111111", "surfaceOverlay": "#111111", "text": "#f5f5f5", "textMuted": "#818181", "border": "#191919", "input": "#1e1e1e", "focus": "#346bf1", "accent": "#346bf1", "accentForeground": "#ffffff", "secondary": "#111111", "secondaryForeground": "#f5f5f5", "placeholder": "#818181", "error": "#fb414a", "errorForeground": "#ff6467", "errorSurface": "#301214", "warning": "#fe9a00", "warningForeground": "#ffb900", "warningSurface": "#312108", "accentSurface": "#141414", "accentSurfaceForeground": "#f5f5f5", "messageSurface": "#1e1e1e", "messageForeground": "#f5f5f5", "messageAction": "#346bf1", "messageActionForeground": "#ffffff", "messageActionHover": "#3061d9", "codeBackground": "#111111", "codeForeground": "#f5f5f5", "sidebar": "#000000", "sidebarForeground": "#f1f3f7", "sidebarMutedForeground": "#a3a3a3", "sidebarRowHover": "#131313", "sidebarRowActive": "#1a1b1b", "sidebarRowSelected": "#111111", "sidebarBorder": "#141414"} },
    { id: "t3-chat", label: "T3 Chat",
      light: {"canvas": "oklch(0.9824 0.0101 325.6)", "toolbar": "oklch(0.9824 0.0101 325.6)", "toolbarForeground": "oklch(0.3256 0.1161 325.0)", "toolbarBorder": "oklch(0.8567 0.0828 328.9)", "surface": "oklch(0.9718 0.0128 321.8)", "surfaceRaised": "oklch(0.9882 0.0050 325.6)", "surfaceOverlay": "oklch(1 0 0)", "text": "oklch(0.3256 0.1161 325.0)", "textMuted": "oklch(0.4947 0.1909 354.5)", "border": "oklch(0.9235 0.0212 328.0)", "input": "oklch(0.8517 0.0558 336.6)", "focus": "oklch(0.5916 0.2179 0.5)", "accent": "oklch(0.5916 0.2179 0.5)", "accentForeground": "oklch(1 0 0)", "secondary": "oklch(0.8695 0.0675 334.8)", "secondaryForeground": "oklch(0.4447 0.1340 324.7)", "placeholder": "oklch(0.5499 0.0902 323.1)", "error": "oklch(0.6271 0.2489 7.7)", "errorForeground": "oklch(0.4587 0.1696 3.8)", "errorSurface": "oklch(0.9427 0.0320 344.9)", "warning": "oklch(0.7685 0.1646 70.0)", "warningForeground": "oklch(0.5461 0.1430 48.9)", "warningSurface": "oklch(0.9629 0.0152 48.5)", "accentSurface": "oklch(0.9395 0.0242 321.6)", "accentSurfaceForeground": "oklch(0.3962 0.0251 285.1)", "messageSurface": "oklch(0.9267 0.0378 332.6)", "messageForeground": "oklch(0.3545 0.0935 307.5)", "messageAction": "oklch(0.5916 0.2179 0.5)", "messageActionForeground": "oklch(1 0 0)", "messageActionHover": "oklch(0.5390 0.1978 0.3)", "codeBackground": "oklch(0.9538 0.0196 315.6)", "codeForeground": "oklch(0.4451 0.1300 307.0)", "sidebar": "oklch(0.9288 0.0311 322.5)", "sidebarForeground": "oklch(0.3962 0.0251 285.1)", "sidebarMutedForeground": "oklch(0.4947 0.1909 354.5)", "sidebarRowHover": "oklch(0.9788 0.0013 106.4)", "sidebarRowActive": "oklch(0.9788 0.0013 106.4)", "sidebarRowSelected": "oklch(0.9788 0.0013 106.4)", "sidebarBorder": "oklch(0.9383 0.0025 48.7)"},
      dark: {"canvas": "oklch(0.2281 0.0203 307.4)", "toolbar": "oklch(0.2281 0.0203 307.4)", "toolbarForeground": "oklch(0.9807 0.0040 301.4)", "toolbarBorder": "oklch(0.2669 0.0152 302.4)", "surface": "oklch(0.2671 0.0201 311.7)", "surfaceRaised": "oklch(0.2798 0.0215 309.5)", "surfaceOverlay": "oklch(0.1547 0.0131 338.9)", "text": "oklch(0.9807 0.0040 301.4)", "textMuted": "oklch(0.8803 0.0307 342.6)", "border": "oklch(0.2669 0.0152 302.4)", "input": "oklch(0.2668 0.0289 344.4)", "focus": "oklch(0.5916 0.2179 0.5)", "accent": "oklch(0.4606 0.1853 4.0)", "accentForeground": "oklch(0.9012 0.0571 343.6)", "secondary": "oklch(0.3136 0.0305 310.0)", "secondaryForeground": "oklch(0.8482 0.0382 307.9)", "placeholder": "oklch(0.6570 0.0282 307.9)", "error": "oklch(0.4587 0.1696 3.8)", "errorForeground": "oklch(0.9012 0.0571 343.6)", "errorSurface": "oklch(0.2590 0.0479 340.0)", "warning": "oklch(0.7685 0.1646 70.0)", "warningForeground": "oklch(0.8368 0.1644 84.4)", "warningSurface": "oklch(0.3217 0.0362 60.8)", "accentSurface": "oklch(0.3649 0.0507 308.4)", "accentSurfaceForeground": "oklch(0.9646 0.0091 341.8)", "messageSurface": "oklch(0.2737 0.0255 309.0)", "messageForeground": "oklch(0.9498 0.0212 306.8)", "messageAction": "oklch(0.4606 0.1853 4.0)", "messageActionForeground": "oklch(0.9012 0.0571 343.6)", "messageActionHover": "oklch(0.4587 0.1846 3.8)", "codeBackground": "oklch(0.2281 0.0203 307.4)", "codeForeground": "oklch(0.8487 0.0642 306.6)", "sidebar": "oklch(0.1857 0.0193 322.1)", "sidebarForeground": "oklch(0.9674 0.0013 286.3)", "sidebarMutedForeground": "oklch(0.8803 0.0307 342.6)", "sidebarRowHover": "oklch(0.2336 0.0260 338.1)", "sidebarRowActive": "oklch(0.2336 0.0260 338.1)", "sidebarRowSelected": "oklch(0.2336 0.0260 338.1)", "sidebarBorder": "oklch(0.2691 0.0307 351.0)"} },
    { id: "grove", label: "Grove",
      light: {"canvas": "oklch(0.9723 0.0054 157.1)", "toolbar": "oklch(0.9723 0.0054 157.1)", "toolbarForeground": "oklch(0.2220 0.0347 328.9)", "toolbarBorder": "oklch(0.9094 0.0215 164.6)", "surface": "oklch(0.9723 0.0054 157.1)", "surfaceRaised": "oklch(0.9492 0.0044 159.0)", "surfaceOverlay": "oklch(0.9326 0.0037 160.9)", "text": "oklch(0.2220 0.0347 328.9)", "textMuted": "oklch(0.5404 0.0149 326.1)", "border": "oklch(0.8648 0.0131 167.2)", "input": "oklch(0.8297 0.0160 168.2)", "focus": "oklch(0.5232 0.1122 158.0)", "accent": "oklch(0.5232 0.1122 158.0)", "accentForeground": "oklch(0.9903 0.0084 325.6)", "secondary": "oklch(0.9364 0.0146 163.5)", "secondaryForeground": "oklch(0.2220 0.0347 328.9)", "placeholder": "oklch(0.5296 0.0155 326.2)", "error": "oklch(0.6378 0.2372 25.4)", "errorForeground": "oklch(0.5094 0.2085 28.5)", "errorSurface": "oklch(0.9369 0.0142 26.2)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.5450 0.1550 45.3)", "warningSurface": "oklch(0.9531 0.0200 93.3)", "accentSurface": "oklch(0.9094 0.0215 164.6)", "accentSurfaceForeground": "oklch(0.2220 0.0347 328.9)", "messageSurface": "oklch(0.8913 0.0261 164.9)", "messageForeground": "oklch(0.2220 0.0347 328.9)", "messageAction": "oklch(0.5350 0.1064 77.5)", "messageActionForeground": "oklch(0.9903 0.0084 325.6)", "messageActionHover": "oklch(0.4887 0.0965 77.8)", "codeBackground": "oklch(0.9558 0.0047 158.3)", "codeForeground": "oklch(0.2220 0.0347 328.9)", "sidebar": "oklch(0.9364 0.0146 163.5)", "sidebarForeground": "oklch(0.2220 0.0347 328.9)", "sidebarMutedForeground": "oklch(0.5156 0.0119 318.8)", "sidebarRowHover": "oklch(0.8866 0.0273 164.9)", "sidebarRowActive": "oklch(0.8533 0.0359 165.1)", "sidebarRowSelected": "oklch(0.8366 0.0402 165.1)", "sidebarBorder": "oklch(0.8602 0.0102 168.3)"},
      dark: {"canvas": "oklch(0.2608 0.0215 162.7)", "toolbar": "oklch(0.2608 0.0215 162.7)", "toolbarForeground": "oklch(0.9903 0.0084 325.6)", "toolbarBorder": "oklch(0.4646 0.0660 158.7)", "surface": "oklch(0.2608 0.0215 162.7)", "surfaceRaised": "oklch(0.3631 0.0165 165.3)", "surfaceOverlay": "oklch(0.4118 0.0143 166.6)", "text": "oklch(0.9903 0.0084 325.6)", "textMuted": "oklch(0.6667 0.0042 187.2)", "border": "oklch(0.4574 0.0440 160.9)", "input": "oklch(0.5198 0.0498 160.8)", "focus": "oklch(0.7962 0.1330 157.3)", "accent": "oklch(0.7962 0.1330 157.3)", "accentForeground": "oklch(0.2220 0.0347 328.9)", "secondary": "oklch(0.3804 0.0483 159.6)", "secondaryForeground": "oklch(0.9903 0.0084 325.6)", "placeholder": "oklch(0.7392 0.0022 223.2)", "error": "oklch(0.6551 0.2211 23.4)", "errorForeground": "oklch(0.7042 0.1875 22.2)", "errorSurface": "oklch(0.3127 0.0292 32.1)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.8290 0.1712 81.0)", "warningSurface": "oklch(0.3455 0.0468 99.7)", "accentSurface": "oklch(0.4370 0.0603 158.9)", "accentSurfaceForeground": "oklch(0.9903 0.0084 325.6)", "messageSurface": "oklch(0.4701 0.0672 158.6)", "messageForeground": "oklch(0.9903 0.0084 325.6)", "messageAction": "oklch(0.7916 0.1297 83.2)", "messageActionForeground": "oklch(0.2220 0.0347 328.9)", "messageActionHover": "oklch(0.8152 0.1179 84.2)", "codeBackground": "oklch(0.3129 0.0189 164.0)", "codeForeground": "oklch(0.9903 0.0084 325.6)", "sidebar": "oklch(0.3099 0.0328 160.9)", "sidebarForeground": "oklch(0.9903 0.0084 325.6)", "sidebarMutedForeground": "oklch(0.7113 0.0076 175.8)", "sidebarRowHover": "oklch(0.3749 0.0471 159.6)", "sidebarRowActive": "oklch(0.4168 0.0560 159.1)", "sidebarRowSelected": "oklch(0.4374 0.0604 158.9)", "sidebarBorder": "oklch(0.5692 0.0159 167.0)"} },
    { id: "ocean", label: "Ocean",
      light: {"canvas": "oklch(0.9741 0.0028 241.5)", "toolbar": "oklch(0.9741 0.0028 241.5)", "toolbarForeground": "oklch(0.2220 0.0347 328.9)", "toolbarBorder": "oklch(0.9129 0.0188 241.8)", "surface": "oklch(0.9741 0.0028 241.5)", "surfaceRaised": "oklch(0.9510 0.0029 258.3)", "surfaceOverlay": "oklch(0.9344 0.0031 269.1)", "text": "oklch(0.2220 0.0347 328.9)", "textMuted": "oklch(0.5415 0.0174 323.5)", "border": "oklch(0.8676 0.0134 252.3)", "input": "oklch(0.8329 0.0173 252.5)", "focus": "oklch(0.5366 0.1202 247.0)", "accent": "oklch(0.5366 0.1202 247.0)", "accentForeground": "oklch(0.9903 0.0084 325.6)", "secondary": "oklch(0.9392 0.0119 241.7)", "secondaryForeground": "oklch(0.2220 0.0347 328.9)", "placeholder": "oklch(0.5307 0.0179 323.7)", "error": "oklch(0.6378 0.2372 25.4)", "errorForeground": "oklch(0.5094 0.2085 28.5)", "errorSurface": "oklch(0.9387 0.0163 7.1)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.5469 0.1555 45.3)", "warningSurface": "oklch(0.9548 0.0160 81.7)", "accentSurface": "oklch(0.9129 0.0188 241.8)", "accentSurfaceForeground": "oklch(0.2220 0.0347 328.9)", "messageSurface": "oklch(0.8953 0.0234 241.9)", "messageForeground": "oklch(0.2220 0.0347 328.9)", "messageAction": "oklch(0.4939 0.0817 201.5)", "messageActionForeground": "oklch(0.9903 0.0084 325.6)", "messageActionHover": "oklch(0.4515 0.0744 201.5)", "codeBackground": "oklch(0.9576 0.0029 253.6)", "codeForeground": "oklch(0.2220 0.0347 328.9)", "sidebar": "oklch(0.9392 0.0119 241.7)", "sidebarForeground": "oklch(0.2220 0.0347 328.9)", "sidebarMutedForeground": "oklch(0.5173 0.0189 311.4)", "sidebarRowHover": "oklch(0.8907 0.0246 241.9)", "sidebarRowActive": "oklch(0.8583 0.0333 242.0)", "sidebarRowSelected": "oklch(0.8421 0.0376 242.1)", "sidebarBorder": "oklch(0.8628 0.0113 256.9)"},
      dark: {"canvas": "oklch(0.2426 0.0241 250.5)", "toolbar": "oklch(0.2426 0.0241 250.5)", "toolbarForeground": "oklch(0.9903 0.0084 325.6)", "toolbarBorder": "oklch(0.4399 0.0561 243.4)", "surface": "oklch(0.2426 0.0241 250.5)", "surfaceRaised": "oklch(0.3484 0.0199 253.6)", "surfaceOverlay": "oklch(0.3985 0.0182 255.7)", "text": "oklch(0.9903 0.0084 325.6)", "textMuted": "oklch(0.6522 0.0114 273.3)", "border": "oklch(0.4386 0.0394 245.4)", "input": "oklch(0.5009 0.0435 244.7)", "focus": "oklch(0.7589 0.1058 241.5)", "accent": "oklch(0.7589 0.1058 241.5)", "accentForeground": "oklch(0.2220 0.0347 328.9)", "secondary": "oklch(0.3587 0.0431 244.9)", "secondaryForeground": "oklch(0.9903 0.0084 325.6)", "placeholder": "oklch(0.7216 0.0101 281.2)", "error": "oklch(0.6551 0.2211 23.4)", "errorForeground": "oklch(0.7021 0.1892 22.2)", "errorSurface": "oklch(0.2989 0.0364 350.0)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.8290 0.1712 81.0)", "warningSurface": "oklch(0.3294 0.0287 84.4)", "accentSurface": "oklch(0.4133 0.0518 243.8)", "accentSurfaceForeground": "oklch(0.9903 0.0084 325.6)", "messageSurface": "oklch(0.4452 0.0569 243.4)", "messageForeground": "oklch(0.9903 0.0084 325.6)", "messageAction": "oklch(0.7933 0.1050 199.8)", "messageActionForeground": "oklch(0.2220 0.0347 328.9)", "messageActionHover": "oklch(0.8153 0.0961 199.8)", "codeBackground": "oklch(0.2966 0.0218 251.9)", "codeForeground": "oklch(0.9903 0.0084 325.6)", "sidebar": "oklch(0.2903 0.0320 247.2)", "sidebarForeground": "oklch(0.9903 0.0084 325.6)", "sidebarMutedForeground": "oklch(0.6909 0.0139 266.4)", "sidebarRowHover": "oklch(0.3533 0.0422 245.0)", "sidebarRowActive": "oklch(0.3938 0.0487 244.1)", "sidebarRowSelected": "oklch(0.4137 0.0519 243.8)", "sidebarBorder": "oklch(0.5585 0.0190 256.2)"} },
    { id: "ember", label: "Ember",
      light: {"canvas": "oklch(0.9765 0.0026 60.7)", "toolbar": "oklch(0.9765 0.0026 60.7)", "toolbarForeground": "oklch(0.2220 0.0347 328.9)", "toolbarBorder": "oklch(0.9165 0.0183 49.5)", "surface": "oklch(0.9765 0.0026 60.7)", "surfaceRaised": "oklch(0.9533 0.0027 42.2)", "surfaceOverlay": "oklch(0.9366 0.0028 29.9)", "text": "oklch(0.2220 0.0347 328.9)", "textMuted": "oklch(0.5430 0.0173 331.9)", "border": "oklch(0.8706 0.0132 39.4)", "input": "oklch(0.8362 0.0171 38.6)", "focus": "oklch(0.5528 0.1294 44.6)", "accent": "oklch(0.5528 0.1294 44.6)", "accentForeground": "oklch(0.9903 0.0084 325.6)", "secondary": "oklch(0.9422 0.0115 50.7)", "secondaryForeground": "oklch(0.2220 0.0347 328.9)", "placeholder": "oklch(0.5323 0.0177 331.7)", "error": "oklch(0.6378 0.2372 25.4)", "errorForeground": "oklch(0.5094 0.2085 28.5)", "errorSurface": "oklch(0.9410 0.0199 19.3)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.5491 0.1561 45.3)", "warningSurface": "oklch(0.9571 0.0208 76.7)", "accentSurface": "oklch(0.9165 0.0183 49.5)", "accentSurfaceForeground": "oklch(0.2220 0.0347 328.9)", "messageSurface": "oklch(0.8992 0.0229 49.1)", "messageForeground": "oklch(0.2220 0.0347 328.9)", "messageAction": "oklch(0.5163 0.1616 24.8)", "messageActionForeground": "oklch(0.9903 0.0084 325.6)", "messageActionHover": "oklch(0.4712 0.1458 24.6)", "codeBackground": "oklch(0.9599 0.0026 47.5)", "codeForeground": "oklch(0.2220 0.0347 328.9)", "sidebar": "oklch(0.9422 0.0115 50.7)", "sidebarForeground": "oklch(0.2220 0.0347 328.9)", "sidebarMutedForeground": "oklch(0.5191 0.0192 343.4)", "sidebarRowHover": "oklch(0.8948 0.0241 49.0)", "sidebarRowActive": "oklch(0.8631 0.0328 48.5)", "sidebarRowSelected": "oklch(0.8472 0.0372 48.4)", "sidebarBorder": "oklch(0.8655 0.0111 35.2)"},
      dark: {"canvas": "oklch(0.2458 0.0191 42.0)", "toolbar": "oklch(0.2458 0.0191 42.0)", "toolbarForeground": "oklch(0.9903 0.0084 325.6)", "toolbarBorder": "oklch(0.4426 0.0608 50.7)", "surface": "oklch(0.2458 0.0191 42.0)", "surfaceRaised": "oklch(0.3512 0.0156 37.5)", "surfaceOverlay": "oklch(0.4011 0.0143 34.8)", "text": "oklch(0.9903 0.0084 325.6)", "textMuted": "oklch(0.6540 0.0095 13.2)", "border": "oklch(0.4409 0.0402 48.8)", "input": "oklch(0.5030 0.0457 49.4)", "focus": "oklch(0.7621 0.1241 52.0)", "accent": "oklch(0.7621 0.1241 52.0)", "accentForeground": "oklch(0.2220 0.0347 328.9)", "secondary": "oklch(0.3614 0.0440 49.5)", "secondaryForeground": "oklch(0.9903 0.0084 325.6)", "placeholder": "oklch(0.7235 0.0087 4.5)", "error": "oklch(0.6551 0.2211 23.4)", "errorForeground": "oklch(0.7021 0.1892 22.2)", "errorSurface": "oklch(0.3109 0.0596 24.3)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.8290 0.1712 81.0)", "warningSurface": "oklch(0.3391 0.0556 66.9)", "accentSurface": "oklch(0.4160 0.0553 50.4)", "accentSurfaceForeground": "oklch(0.9903 0.0084 325.6)", "messageSurface": "oklch(0.4479 0.0618 50.8)", "messageForeground": "oklch(0.9903 0.0084 325.6)", "messageAction": "oklch(0.7479 0.1355 29.4)", "messageActionForeground": "oklch(0.2220 0.0347 328.9)", "messageActionHover": "oklch(0.7751 0.1179 29.0)", "codeBackground": "oklch(0.2996 0.0172 39.9)", "codeForeground": "oklch(0.9903 0.0084 325.6)", "sidebar": "oklch(0.2933 0.0295 46.8)", "sidebarForeground": "oklch(0.9903 0.0084 325.6)", "sidebarMutedForeground": "oklch(0.6918 0.0125 24.6)", "sidebarRowHover": "oklch(0.3561 0.0429 49.3)", "sidebarRowActive": "oklch(0.3966 0.0513 50.2)", "sidebarRowSelected": "oklch(0.4164 0.0554 50.4)", "sidebarBorder": "oklch(0.5603 0.0169 36.1)"} },
    { id: "iris", label: "Iris",
      light: {"canvas": "oklch(0.9765 0.0038 303.2)", "toolbar": "oklch(0.9765 0.0038 303.2)", "toolbarForeground": "oklch(0.2220 0.0347 328.9)", "toolbarBorder": "oklch(0.9148 0.0229 299.9)", "surface": "oklch(0.9765 0.0038 303.2)", "surfaceRaised": "oklch(0.9533 0.0045 307.6)", "surfaceOverlay": "oklch(0.9366 0.0050 310.1)", "text": "oklch(0.2220 0.0347 328.9)", "textMuted": "oklch(0.5430 0.0188 325.6)", "border": "oklch(0.8696 0.0182 303.8)", "input": "oklch(0.8347 0.0234 303.6)", "focus": "oklch(0.5253 0.1537 294.1)", "accent": "oklch(0.5253 0.1537 294.1)", "accentForeground": "oklch(0.9903 0.0084 325.6)", "secondary": "oklch(0.9413 0.0146 300.4)", "secondaryForeground": "oklch(0.2220 0.0347 328.9)", "placeholder": "oklch(0.5321 0.0193 325.7)", "error": "oklch(0.6378 0.2372 25.4)", "errorForeground": "oklch(0.5094 0.2085 28.5)", "errorSurface": "oklch(0.9410 0.0195 4.2)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.5491 0.1561 45.3)", "warningSurface": "oklch(0.9570 0.0161 69.9)", "accentSurface": "oklch(0.9148 0.0229 299.9)", "accentSurfaceForeground": "oklch(0.2220 0.0347 328.9)", "messageSurface": "oklch(0.8971 0.0285 299.7)", "messageForeground": "oklch(0.2220 0.0347 328.9)", "messageAction": "oklch(0.5160 0.1852 340.7)", "messageActionForeground": "oklch(0.9903 0.0084 325.6)", "messageActionHover": "oklch(0.4710 0.1674 340.6)", "codeBackground": "oklch(0.9599 0.0043 306.5)", "codeForeground": "oklch(0.2220 0.0347 328.9)", "sidebar": "oklch(0.9413 0.0146 300.4)", "sidebarForeground": "oklch(0.2220 0.0347 328.9)", "sidebarMutedForeground": "oklch(0.5184 0.0236 320.6)", "sidebarRowHover": "oklch(0.8925 0.0300 299.7)", "sidebarRowActive": "oklch(0.8597 0.0405 299.3)", "sidebarRowSelected": "oklch(0.8432 0.0458 299.1)", "sidebarBorder": "oklch(0.8648 0.0159 305.3)"},
      dark: {"canvas": "oklch(0.2259 0.0310 293.7)", "toolbar": "oklch(0.2259 0.0310 293.7)", "toolbarForeground": "oklch(0.9903 0.0084 325.6)", "toolbarBorder": "oklch(0.3954 0.0855 294.1)", "surface": "oklch(0.2259 0.0310 293.7)", "surfaceRaised": "oklch(0.3352 0.0260 296.3)", "surfaceOverlay": "oklch(0.3867 0.0240 297.5)", "text": "oklch(0.9903 0.0084 325.6)", "textMuted": "oklch(0.6404 0.0161 304.1)", "border": "oklch(0.4087 0.0585 295.8)", "input": "oklch(0.4675 0.0657 296.2)", "focus": "oklch(0.6717 0.1691 293.9)", "accent": "oklch(0.6717 0.1691 293.9)", "accentForeground": "oklch(0.2220 0.0347 328.9)", "secondary": "oklch(0.3254 0.0636 294.2)", "secondaryForeground": "oklch(0.9903 0.0084 325.6)", "placeholder": "oklch(0.7062 0.0145 306.6)", "error": "oklch(0.6551 0.2211 23.4)", "errorForeground": "oklch(0.7021 0.1892 22.2)", "errorSurface": "oklch(0.2916 0.0547 352.2)", "warning": "oklch(0.7724 0.1727 65.3)", "warningForeground": "oklch(0.8290 0.1712 81.0)", "warningSurface": "oklch(0.3189 0.0338 51.6)", "accentSurface": "oklch(0.3724 0.0784 294.2)", "accentSurfaceForeground": "oklch(0.9903 0.0084 325.6)", "messageSurface": "oklch(0.3999 0.0869 294.1)", "messageForeground": "oklch(0.9903 0.0084 325.6)", "messageAction": "oklch(0.7899 0.1300 337.6)", "messageActionForeground": "oklch(0.2220 0.0347 328.9)", "messageActionHover": "oklch(0.8135 0.1141 337.2)", "codeBackground": "oklch(0.2818 0.0283 295.1)", "codeForeground": "oklch(0.9903 0.0084 325.6)", "sidebar": "oklch(0.2667 0.0446 294.1)", "sidebarForeground": "oklch(0.9903 0.0084 325.6)", "sidebarMutedForeground": "oklch(0.6687 0.0215 302.9)", "sidebarRowHover": "oklch(0.3208 0.0621 294.2)", "sidebarRowActive": "oklch(0.3556 0.0731 294.2)", "sidebarRowSelected": "oklch(0.3728 0.0785 294.2)", "sidebarBorder": "oklch(0.5458 0.0275 299.8)"} }
  ];

  const SETTINGS_KEY = "multiplayer_theme_v1";
  const T3_KEY = "multiplayer_t3_theme_v1";
  const root = document.documentElement;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
  const roles = Object.keys(THEMES[0].light);
  const listeners = new Set();

  const panel = location.search === "?panel" && window.parent !== window;

  function load(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Private window: the choice lasts until the page closes.
    }
  }

  const saved = load(SETTINGS_KEY) || {};
  // "match" means "whatever my T3 Code app uses", for both settings.
  const settings = {
    theme: THEMES.some((t) => t.id === saved.theme) ? saved.theme : "match",
    mode: ["light", "dark", "system"].includes(saved.mode) ? saved.mode : "match"
  };
  let t3 = load(T3_KEY);

  const systemMode = () => (prefersDark.matches ? "dark" : "light");
  const themeById = (id) => THEMES.find((t) => t.id === id);

  function resolve(choice = settings) {
    const mode = choice.mode === "match" ? t3?.mode || "system" : choice.mode;
    const wanted = mode === "system" ? systemMode() : mode;
    if (choice.theme !== "match") {
      const theme = themeById(choice.theme);
      return { label: theme.label, appearance: wanted, colors: theme[wanted] };
    }
    const slot = t3?.[wanted] || { id: "t3-code", appearance: wanted };
    const stock = THEMES[0][slot.appearance];
    const builtIn = themeById(slot.id);
    return {
      label: builtIn?.label || slot.label || "T3 Code",
      appearance: slot.appearance,
      colors: builtIn ? builtIn[slot.appearance] : { ...stock, ...slot.colors }
    };
  }

  function apply() {
    if (look) return applyLook();
    const { appearance, colors } = resolve();
    root.dataset.appearance = appearance;
    root.style.colorScheme = appearance;
    for (const role of roles) {
      root.style.setProperty(`--${role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, colors[role]);
    }
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colors.sidebar);
    for (const fn of listeners) fn();
  }

  /* As the panel next to T3 Code: exactly the colours the page around it has right now. */
  const FROM_PAGE = {
    canvas: "background", toolbar: "background", "toolbar-foreground": "foreground", "toolbar-border": "border",
    surface: "card", "surface-raised": "card", "surface-overlay": "popover", text: "foreground", "text-muted": "muted-foreground",
    border: "border", input: "input", focus: "ring", accent: "primary", "accent-foreground": "primary-foreground",
    secondary: "secondary", "secondary-foreground": "secondary-foreground", placeholder: "muted-foreground",
    error: "destructive", "error-foreground": "destructive-foreground", warning: "warning", "warning-foreground": "warning-foreground",
    "accent-surface": "accent", "accent-surface-foreground": "accent-foreground", "message-action": "primary",
    "message-action-foreground": "primary-foreground", "message-action-hover": "primary", "code-background": "card",
    "code-foreground": "foreground", sidebar: "sidebar", "sidebar-foreground": "sidebar-foreground",
    "sidebar-muted-foreground": "sidebar-muted-foreground", "sidebar-border": "sidebar-border", success: "success"
  };
  const LOOK_KEY = "multiplayer_panel_look_v1";
  let look = null;
  function applyLook() {
    if (!look) return;
    const { appearance, colors } = { appearance: look.dark ? "dark" : "light", colors: THEMES[0][look.dark ? "dark" : "light"] };
    root.dataset.appearance = appearance;
    root.style.colorScheme = appearance;
    for (const role of roles) root.style.setProperty(`--${role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, colors[role]);
    for (const [ours, theirs] of Object.entries(FROM_PAGE)) {
      if (look.colours[theirs]) root.style.setProperty(`--${ours}`, look.colours[theirs]);
    }
    if (look.font) root.style.setProperty("--sans", look.font);
  }
  if (panel) {
    root.dataset.panel = "";
    look = load(LOOK_KEY);
  }

  prefersDark.addEventListener("change", apply);
  window.addEventListener("storage", (e) => {
    if (e.key === SETTINGS_KEY) Object.assign(settings, { theme: "match", mode: "match" }, load(SETTINGS_KEY));
    else if (e.key === T3_KEY) t3 = load(T3_KEY);
    else return;
    apply();
  });

  window.MultiplayerTheme = {
    themes: THEMES,
    settings,
    resolve,
    /** Theme of the T3 Code app on this person's machine, if we know it. */
    get t3() {
      return t3;
    },
    setT3(next) {
      if (!next || JSON.stringify(next) === JSON.stringify(t3)) return;
      t3 = next;
      save(T3_KEY, t3);
      apply();
    },
    set(patch) {
      Object.assign(settings, patch);
      save(SETTINGS_KEY, settings);
      apply();
    },
    /** Whether this is the panel next to T3 Code, rather than a page of its own. */
    panel,
    setLook(next) {
      look = next;
      save(LOOK_KEY, look);
      applyLook();
    },
    onChange(fn) {
      listeners.add(fn);
    }
  };

  apply();
})();
