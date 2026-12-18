import { mount } from './mount.tsx';
import { ExtensionApp } from '../App.tsx';
// First run opens as a full tab; once finished it becomes the dashboard home.
mount(<ExtensionApp surface="dashboard" />);
