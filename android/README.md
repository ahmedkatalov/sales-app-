# Okvion Sales для Android

Проект собирает интерфейс из соседнего каталога frontend. API рабочей кассы доступен через https://okvionsales.ru/api/. Демо загружается из APK в отдельном WebView без доступа к API, принтерам и постоянной сессии рабочего приложения. Настраивать DNS для демо не требуется.

Для повторной сборки используйте JDK 21, Android SDK 36 с Build Tools 35.0.0 и Node.js 22. Из корня проекта на этом Mac выполните

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$JAVA_HOME/bin:$PATH"
(cd frontend && npm ci && npm run lint && npm test)
android/release.sh
```

Подписанный APK появится в output/rustore/. При отсутствии сети можно передать скрипту --offline, если зависимости Gradle уже загружены и npm ci был выполнен ранее.

## Подпись и обновления

Ключ и пароль хранятся отдельно от проекта в ~/.android/okvionsales/. Сохраните зашифрованную резервную копию этой папки в защищённом хранилище владельца. Не добавляйте её в Git или в материалы для магазина. Для повторной подписи можно указать путь к восстановленной папке через OKVION_SIGNING_HOME. Потеря этой пары может помешать обновлениям.

При обновлении увеличьте versionCode и измените versionName в app/build.gradle. Сохраняйте applicationId ru.okvionsales.app и тот же ключ подписи. Кабинет приложения находится по адресу https://console.rustore.ru/apps/2063815414/versions.

## Проверка

На тестовом телефоне проверьте запуск, клавиатуру, выбор файлов, вход и выход, открытие категории, пробную продажу и системную печать. Для прямой печати используйте сопряжённый Bluetooth Classic ESC/POS либо совместимый USB-принтер через OTG. Режим Xprinter P83 в APK поддерживает USB. Перед использованием проверьте пробный чек на конкретном оборудовании.
