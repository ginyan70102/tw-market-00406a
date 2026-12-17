# PRO MARKET TERMINAL — 免費雲端上線教學（GitHub + Render，免信用卡）

這個資料夾裡面已經把原本的 Windows 看板轉成**跨平台零依賴 Node.js 雲端版**，只需要把這資料夾裡的檔案傳上 GitHub 並連結 Render 即可免費上線。

> 小提示：GitHub 與 Render 都是英文網頁，若使用 Chrome / Edge，在網頁空白處按右鍵 → **「翻譯成繁體中文」** 就能全程中文操作！

---

## 第一步：上傳到 GitHub（約 2 分鐘）
1. 打開 [https://github.com](https://github.com) 註冊或登入免費帳號。
2. 點右上角 **`+`** → **`New repository`**（建立新儲存庫）：
   - `Repository name` 隨便取一個英文名字（例如 `my-market-terminal`）。
   - 若不想被別人看到，下面可選 **`Private`**（私人）。
   - 按綠色按鈕 **`Create repository`**。
3. 在新出現的頁面中，找到並點擊藍色連結 **`uploading an existing file`**（上傳現有檔案）。
4. 打開本機 `cloud-deploy` 資料夾，把裡面 **6 個檔案**（包含 `server.js`、`package.json`、`index.html`、`manifest.json`、`icon.svg`、`README.md`）**全部用滑鼠拖進網頁框框裡**。
5. 等檔案上傳完成後，滑到最下面按綠色按鈕 **`Commit changes`**。

---

## 第二步：在 Render 免費上線（免信用卡，約 2 分鐘）
1. 打開 [https://render.com](https://render.com) → 點 **`Get Started for Free`** → 選 **`GitHub`** 直接授權登入。
2. 登入後點右上角 **`+ New`** → 選 **`Web Service`**。
3. 在清單中找到剛才建立的 `my-market-terminal`，點右側 **`Connect`**。
4. 檢查設定欄位（通常會自動帶入）：
   - **Region**：選 **`Singapore`**（新加坡，離台灣最近、速度最快）
   - **Branch**：`main`
   - **Runtime**：`Node`
   - **Build Command**：留空或 `npm install`（本專案零外部套件，幾乎秒完成）
   - **Start Command**：`npm start`
   - **Instance Type**：選 **`Free ($0/month)`**
5. 按最下面 **`Deploy Web Service`**，等約 1～2 分鐘看到畫面上出現 **`Live`**，最上方就會顯示您的專屬網址（例如 `https://my-market-terminal.onrender.com`）！

---

## 第三步：手機加入主畫面變成 App
- **iPhone（Safari）**：打開該網址 → 點底部「分享」圖示 → 點 **「加入主畫面」**。
- **Android（Chrome）**：打開該網址 → 點右上角 `⋮` → 點 **「安裝應用程式」**。

> 注意：Render 免費版若超過 15 分鐘無人開啟會自動休眠，下次打開時需要等待約 20～30 秒喚醒；喚醒後即可順暢每 15 秒即時更新。
