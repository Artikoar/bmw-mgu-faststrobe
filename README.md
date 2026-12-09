# Строб для BMW с головным устройством MGU (iDrive 7)

## $\color{red}{\textsf{WARNING!}}$
## $\color{red}{\textsf{I made this app}}$
## $\color{red}{\textsf{for myself, for testing.}}$
## $\color{red}{\textsf{Use it at your own risk.}}$

## $\color{red}{\textsf{ВНИМАНИЕ!}}$
## $\color{red}{\textsf{Приложение сделано}}$
## $\color{red}{\textsf{для себя, для тестов.}}$
## $\color{red}{\textsf{Используйте на свой}}$
## $\color{red}{\textsf{страх и риск.}}$

Приложение «Стробы (A)» (`vr_strobe`) мигает штатными противотуманками и фарами: левая сторона, потом правая.
Только для шоу на закрытой площадке. На дорогах общего пользования мигающий свет запрещён.

Проверено на BMW X6 G06 2021. Настройки и отправляемые команды описаны в [apps/vr_strobe](apps/vr_strobe/README.md).

## Что нужно

- BMW с головным устройством MGU (iDrive 7), root по SSH и установленный
  [mgu-store](https://github.com/robertnisipeanu/mgu-store).
- Интернет в машине на время установки.

## Как поставить

1. Выложите этот репозиторий на GitHub.
2. В Store: Add source, GitHub, `<ваш-аккаунт>/<репозиторий>`, канал `branch`.
3. Установите «Стробы (A)».

## Сборка вручную

Нужен `oap-sdk`, извлечённый из своего головного устройства:

```
node kit/tools/extract_sdk.js <путь/к/app.js>
python kit/tools/build.py vr_strobe
```

Пакеты появятся в `dist/`. Без SDK можно проверить сборку: `python kit/tools/build.py --preview-only vr_strobe`.

## Разработка

Предпросмотр экранов на компьютере (нужен Node.js):

```
python kit/tools/build.py --preview-only vr_strobe
node kit/tools/preview.js dist/vr_strobe preview
```

`kit/tools/emu.js` (живой эмулятор в браузере) требует `kit/emu/web`, которого в этом репозитории нет.
Он может быть в исходном [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps).

## Происхождение

Выделено из [asloocod/bmw-mgu-apps-public](https://github.com/asloocod/bmw-mgu-apps-public). Кит в `kit/` основан на
[idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps), лицензия в
[kit/LICENSE.idrive7-apps](kit/LICENSE.idrive7-apps).

Это любительское приложение, его ставят на свою ответственность.
