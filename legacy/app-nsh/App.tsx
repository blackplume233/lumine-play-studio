import { mount } from 'nsh';
import { Window } from 'nsh/desktop';
import { startServices, Workbench } from './workbench';

startServices();
mount(() => <Window id="main"><Workbench /></Window>);
