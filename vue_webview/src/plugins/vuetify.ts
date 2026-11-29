/**
 * plugins/vuetify.ts
 *
 * Framework documentation: https://vuetifyjs.com`
 */

// Styles
import '@mdi/font/css/materialdesignicons.css';
import 'vuetify/styles';

import { createVuetify } from 'vuetify';

const nonce = (window as any).cspNonce;
// console.log('Nonce from window.cspNonce:', nonce); 

export default createVuetify({
  theme: {
    cspNonce: nonce,
    themes: {
      vs_light: {
        dark: false,
        colors: {
          primary: '#F5F5F5',
          'ai-banner': '#EEE8F8',
        }
      },
      vs_dark: {
        dark: true,
        colors: {
          primary: '#263238',
          'ai-banner': '#3C315B',
        }
      },
      vs_highContrast: {
        dark: true,
        colors: {
          primary: '#FFFFFF',
          'ai-banner': '#503694',
          secondary: '#000000',
          accent: '#FFFF00',
          error: '#FF0000',
          info: '#00FF00',
          success: '#0000FF',
          warning: '#FFA500',
        }
      }
    }
  }
});
