import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { create, NButton, NButtonGroup, NCard, NCheckbox, NCheckboxGroup, NCollapse,
  NCollapseItem, NConfigProvider, NDatePicker, NDialogProvider, NDivider, NDropdown,
  NDynamicTags, NEmpty, NForm, NFormItem, NInput, NInputGroup, NInputNumber,
  NLoadingBarProvider, NMessageProvider, NModal, NNotificationProvider, NPagination,
  NPopconfirm, NRadio, NRadioGroup, NRate, NSelect, NSlider, NSpace, NSpin,
  NSwitch, NTabPane, NTable, NTabs, NTag, NTimePicker, NTooltip } from 'naive-ui'
import App from './App.vue'
import createRouter from './router'
import createI18n from './i18n'
import { installAuthInterceptor } from './utils/auth-interceptor'
import './styles/tokens.css'
import './assets/styles/global.css'

const app = createApp(App)

const router = createRouter()
const i18n = createI18n()
const pinia = createPinia()

app.use(pinia)
app.use(router)
app.use(i18n)
app.use(create({ components: [NButton, NButtonGroup, NCard, NCheckbox, NCheckboxGroup,
  NCollapse, NCollapseItem, NConfigProvider, NDatePicker, NDialogProvider, NDivider,
  NDropdown, NDynamicTags, NEmpty, NForm, NFormItem, NInput, NInputGroup, NInputNumber,
  NLoadingBarProvider, NMessageProvider, NModal, NNotificationProvider, NPagination,
  NPopconfirm, NRadio, NRadioGroup, NRate, NSelect, NSlider, NSpace, NSpin, NSwitch,
  NTabPane, NTable, NTabs, NTag, NTimePicker, NTooltip] }))

// Any 401 from the local backend sends the user back to the login screen.
installAuthInterceptor(router)

app.mount('#app')
