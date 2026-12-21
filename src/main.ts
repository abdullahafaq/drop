import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/geist/wght.css';
import '@fontsource-variable/geist-mono/wght.css';
import './ui/style.css';
import { fillIcons } from './ui/icons.ts';
import { themeSwitch } from './ui/theme.ts';
import { fillPond } from './ui/pond.ts';
import { App } from './ui/app.ts';

fillIcons();
themeSwitch();
new App(fillPond()).start();
