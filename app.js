import axios from 'axios';
import { wrapper } from 'axios-cookiejar-support';
import fs from 'fs';
import path from 'path';
import qs from 'qs';
import readline from 'readline';
import { CookieJar } from 'tough-cookie';
const base = 'https://web.budgetbakers.com';
const endpoint = `${base}/api`;
const defaultStateDir = '.';
const cookieFileName = '.cookies.json';
const tokenFileName = '.token';

const getState = (dir = defaultStateDir) => ({
    dir,
    cookieFile: path.join(dir, cookieFileName),
    tokenFile: path.join(dir, tokenFileName)
});

let state = getState();
let jar = null;
let client = null;

const ensureStateDir = () => {
    if (!fs.existsSync(state.dir)) { fs.mkdirSync(state.dir, { recursive: true }); }
};
const loadCookieJar = () => {
    if (!fs.existsSync(state.cookieFile)) { return new CookieJar(); }
    try {
        return CookieJar.deserializeSync(JSON.parse(fs.readFileSync(state.cookieFile, 'utf8')));
    } catch {
        return new CookieJar();
    }
};
const saveCookieJar = () => {
    ensureStateDir();
    fs.writeFileSync(state.cookieFile, JSON.stringify(jar.serializeSync(), null, 2));
};
const hasSessionCookie = async () => {
    const cookies = await jar.getCookies(base);
    return cookies.some((cookie) => cookie.key.includes('session-token'));
};
const createClient = () => {
    jar = loadCookieJar();
    client = wrapper(axios.create({ jar, withCredentials: true }));
    client.interceptors.response.use((res) => {
        saveCookieJar();
        return res;
    }, (err) => {
        if (err.response) { saveCookieJar(); }
        return Promise.reject(err);
    });
};
const configureState = (dir = defaultStateDir) => {
    state = getState(dir);
    createClient();
};
configureState();
const loadToken = () => {
    if (!fs.existsSync(state.tokenFile)) { return null; }
    return fs.readFileSync(state.tokenFile, 'utf8').trim() || null;
};
let userId = null;

/**
 * Requests an SSO key for the provided e-mail address.
 * @param {string} email - The e-mail address to request SSO login for.
 * @returns {Promise<string>} Resolves with the SSO key when successful.
 * @throws {Error} If the API call fails or response does not contain an SSO key.
 */
const requestLogin = (email) => new Promise((resolve, reject) => {
    client.post(`${endpoint}/trpc/user.ssoSignInEmail?batch=1`, {
        "0" : { "json": email }
    }, {
        headers: {
            'Content-Type': 'application/json'
        }
    })  
        .then((res) => {
            const ssoKey = res.data[0]?.result?.data?.json;
            if (ssoKey) {
                resolve(ssoKey);
            } else {
                reject(Error('Requesting login failed', { cause: `No SSO key in response: ${JSON.stringify(res.data)}` }));
            }
        })
        .catch((err) => reject(Error('Requesting login failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Prompts the user to paste the SSO token or link sent to their e-mail.
 * Accepts either the raw token or the full link and normalizes to the token.
 * @returns {Promise<string>} Resolves with the SSO token string.
 * @throws {Error} If no input is provided.
 */
const requestSsoToken = () => new Promise((resolve, reject) => {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    rl.question('Enter the link or SSO token that was sent to your e-mail: ', (input) => {
        rl.close();
        if (!input) { reject(Error('Link or SSO token is required')); }
        if (input.includes(`${base}/sso?ssoToken=`)) {
            resolve(input.replace(`${base}/sso?ssoToken=`, ''));
        } else {
            resolve(input);
        }
    });
});

/**
 * Exchanges SSO key and SSO token for an auth token.
 * @param {string} email - The user e-mail associated with the SSO flow.
 * @param {string} ssoKey - The SSO key returned by requestLogin.
 * @param {string} ssoToken - The SSO token provided by the user (from e-mail).
 * @returns {Promise<string>} Resolves with the authentication token.
 * @throws {Error} If the API call fails or the auth token is missing in the response.
 */
const getAuthTokenInfo = (email, ssoKey, ssoToken) => new Promise((resolve, reject) => {
    client.post(`${endpoint}/trpc/user.confirmSsoAuth?batch=1`, {
        "0" : { "json": { 
            ssoKey, 
            ssoToken,
            userEmail: email
    } } }, {        
        headers: {
            'Content-Type': 'application/json'
        }
    })  
        .then((res) => {
            const tokenInfo = res.data[0]?.result?.data?.json;
            if (tokenInfo) {
                resolve(tokenInfo);
            } else{
                reject(Error('Getting auth token info failed', { cause: `No auth token info in response: ${JSON.stringify(res.data)}` }));
            }
        })
        .catch((err) => reject(Error('Getting auth token info failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Retrieves a CSRF token from the API.
 * @returns {Promise<string>} Resolves with the CSRF token string.
 * @throws {Error} If the request fails or the response does not contain a CSRF token.
 */
const getCsrfToken = () => new Promise((resolve, reject) => {
    client.get(`${endpoint}/auth/csrf`)
        .then((res) => {
            const csrfToken = res.data.csrfToken;
            if (csrfToken) {
                resolve(csrfToken);
            } else {
                reject(Error('Getting CSRF token failed', { cause: `No CSRF token in response: ${JSON.stringify(res.data)}` }));
            }
        })
        .catch((err) => reject(Error('Getting CSRF token failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Exchanges auth and CSRF tokens for a session cookie.
 * @param {string} authTokenInfo - The authentication token info from getAuthTokenInfo.
 * @param {string} csrfToken - The CSRF token from getCsrfToken.
 * @returns {Promise<void>} Resolves when the session cookie is set.
 * @throws {Error} If setting the session token fails.
 */
const setSessionToken = async (authTokenInfo, csrfToken) => {
    try {
        const callbackUrl = (await jar.getCookies(base)).find((cookie) => cookie.key.includes('callback-url'))?.value || base;
        await client.post(`${endpoint}/auth/callback/sso`, qs.stringify({
            token: authTokenInfo.token,
            refreshPossibleAt: authTokenInfo.refreshPossibleAt,
            csrfToken,
            callbackUrl,
            json: 'true',
            redirect: 'false'
        }), {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': base,
                'Sec-Fetch-Dest': 'empty',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Site': 'same-origin'
            }
        });
        if (!(await hasSessionCookie())) {
            throw Error('No session cookie in response');
        }
        saveCookieJar();
    } catch (err) {
        const resp = err?.response;
        const errData = resp ? JSON.stringify(resp.data) : err;
        throw Error('Setting session token failed', { cause: errData });
    }
};

/**
 * Retrieves the authenticated user's BudgetBakers user id.
 * @returns {Promise<string>} Resolves with the user id.
 * @throws {Error} If the user id cannot be retrieved or is missing from the response.
 */
const getUserId = () => new Promise((resolve, reject) => {
    client.get(`${endpoint}/trpc/user.getUser?batch=1&input=${encodeURIComponent(JSON.stringify({"0": { json: null, meta: { values: ["undefined"] } } }))}`)
        .then((res) => {
            const userId = res.data[0]?.result?.data?.json?.userId;
            if (userId) {
                resolve(userId);
            } else {
                reject(Error('Getting user id failed', { cause: `No user id in response: ${JSON.stringify(res.data)}` }));
            }
        })
        .catch((err) => reject(Error('Getting user id failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Reuses the locally stored session cookies and refreshes the cached user id.
 * @returns {Promise<string>} Resolves with the user id.
 * @throws {Error} If no cookies exist or the stored session is no longer valid.
 */
const reuseSession = async () => {
    if (!fs.existsSync(state.cookieFile)) { throw Error('No session cookies found'); }
    if (!(await hasSessionCookie())) { throw Error('No session cookie found'); }
    try {
        await client.get(`${endpoint}/auth/session`);
        userId = await getUserId();
        saveCookieJar();
        return userId;
    } catch (err) {
        throw Error('Reusing session cookies failed', { cause: err });
    }
}

/**
 * Mints a fresh web session from the long-lived auth token in `.token`,
 * skipping the e-mail SSO flow entirely. The token can be captured once from
 * the app's traffic and is valid until it expires server-side (~1 year).
 * @returns {Promise<string>} Resolves with userId on success.
 * @throws {Error} If no token is found or the session cannot be established.
 */
const reauthWithToken = async () => {
    const token = loadToken();
    if (!token) { throw Error('No auth token found'); }
    const csrfToken = await getCsrfToken();
    await setSessionToken({ token }, csrfToken);
    userId = await getUserId();
    saveCookieJar();
    return userId;
};

/**
 * Authenticates a user with the BudgetBakers API.
 * @param {string} email - The e-mail address to use for login.
 * @param {string} [stateDir='.'] - Directory where `.cookies.json` is stored.
 * @returns {Promise<string>} Resolves with userId after successful authentication.
 * @throws {Error} If the e-mail address is missing or the login process fails.
 */
const login = async (email, stateDir = '.') => {
    if (!email) { throw Error('Login failed', { cause: 'E-mail address is required' }); }

    configureState(stateDir);
    userId = await reuseSession().catch(() => null);
    if (userId) { return userId; }

    userId = await reauthWithToken().catch(() => null);
    if (userId) { return userId; }

    try {
        const ssoKey = await requestLogin(email);
        const ssoToken = await requestSsoToken();
        const authTokenInfo = await getAuthTokenInfo(email, ssoKey, ssoToken);
        const csrfToken = await getCsrfToken();
        await setSessionToken(authTokenInfo, csrfToken);
        userId = await getUserId();
        saveCookieJar();
        return userId;
    } catch (err) {
        throw Error('Login failed', { cause: err });
    }
}

/**
 * Gets imported files from the BudgetBakers API.
 * @param {string|null} [accountId=null] - Optional account id used to filter imports.
 * @returns {Promise<Array<Object>>} Resolves with the imported files.
 * @throws {Error} If imported files cannot be retrieved.
 */
const getImports = (accountId = null) => new Promise((resolve, reject) => {    
    client.get(`${endpoint}/trpc/imports.getAllImportItems?batch=1&input=${encodeURIComponent(JSON.stringify({"0": { json: null, meta: { values: ["undefined"] } } }))}`)
        .then((res) => {
            const files = res.data[0]?.result?.data?.json?.data;
            if (!files) {
                return reject(Error('Retrieving imported files failed', { cause: `No imported files in response: ${JSON.stringify(res.data)}` }));
            }
            if (accountId) { return resolve(files.filter((file) => file.accountId == accountId)); }
            resolve(files);
        })
        .catch((err) => reject(Error('Retrieving imported files failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Uploads a CSV file to the BudgetBakers import system.
 * @param {string} file - Path to the file to upload.
 * @param {string} importEmail - E-mail address associated with the import.
 * @param {string} accountId - Id of the account the import belongs to.
 * @returns {Promise<boolean>} Resolves with true when the upload succeeds.
 * @throws {Error} If the user id, file, import e-mail, or account id is missing, or if the upload fails.
 */
const upload = async (file, importEmail, accountId) => {
    if (!userId) { throw Error('Uploading file failed', { cause: 'No user id found' }); }
    if (!file || !importEmail || !accountId) { throw Error('Uploading file failed', { cause: 'File to import, import e-mail address and account id are required' }); }
    const headers = {
        'Content-Type': 'text/csv',
        'Origin': base,
        'X-Filename': encodeURIComponent(path.basename(file)),
        'X-Import-Email': importEmail,
        'X-Import-Account-Id': accountId
    };
    try {
        await client.post(`${endpoint}/imports/upload`, fs.readFileSync(file, 'utf8'), { headers });
        return true;
    } catch (err) {
        throw Error('Uploading file failed', { cause: JSON.stringify(err.response.data) });
    }
};

/**
 * Processes an uploaded file for import.
 * @param {string} fileId - Id of the uploaded import item.
 * @param {number} recordLength - Number of rows in the file, including the header row.
 * @returns {Promise<string>} Resolves with the transaction id if import was successful.
 * @throws {Error} If the import response is missing data or the import fails.
 */
const processImport = (fileId, recordLength) => new Promise((resolve, reject) => {
    client.post(`${endpoint}/trpc/imports.importRecords?batch=1`, {
        "0": {
            "json": {
                "columns": [
                    { "type": 3, "colIndex": 0 },
                    { "type": 2, "colIndex": 1 },
                    { "type": 1, "colIndex": 2 },
                    { "type": 6, "colIndex": 3 }
                ],
                "importItemId": fileId,
                "settings": {
                    "skipHeader": true,
                    "delimiter": ",",
                    "timeZone": "UTC",
                    "dateFormatterPattern": "yyyy-MM-dd'T'HH:mm:ss.SSSSSSZ",
                    "hasExpenseColumn": true,
                    "hasFeeColumn": false,
                    "firstRecord": 1,
                    "lastRecord": recordLength,
                    "lastPossibleRecord": recordLength
                }
            }
        }
    }, {        
        headers: {
            'Content-Type': 'application/json'
        }
    })  
        .then((res) => {
            const data = res.data[0]?.result?.data?.json;
            if (!data) {
                return reject(Error('Importing process failed', { cause: `No data in response: ${JSON.stringify(res.data)}` }));
            }
            if (data.success) {
                resolve(data.data.transactionId);
            } else {
                reject(Error('Importing process failed', { cause: `Import failed: ${JSON.stringify(data)}` }));
            }            
        })
        .catch((err) => reject(Error('Importing process failed', { cause: JSON.stringify(err.response.data) })));
});

/**
 * Imports a CSV file into BudgetBakers.
 * @param {Object} params - Import parameters.
 * @param {string} params.file - Path to the CSV file to import.
 * @param {string} params.importEmail - E-mail address for the import endpoint.
 * @param {string} params.accountId - Id of the account to import the transactions into.
 * @param {boolean} [params.newRecordsOnly=true] - Whether to rewrite the file with only records newer than the latest import.
 * @param {boolean} [params.process=true] - Whether to process the uploaded file immediately.
 * @returns {Promise<string>} Resolves with a transaction id, import item id, or up-to-date message.
 * @throws {Error} If validation, upload, or import processing fails.
 */
const importFile = async (params) => {
    const { file, importEmail, accountId, newRecordsOnly = true, process = true } = params;
    if (!file || !fs.existsSync(file)) { throw Error('Import failed', { cause: 'File not specified or not found' }); }
    if (!importEmail) { throw Error('Import failed', { cause: 'Import e-mail address required' }); }
    if (!accountId) { throw Error('Import failed', { cause: 'Account id required' }); }

    let fileContent = await fs.promises.readFile(file, 'utf8');
    if (!fileContent) { throw Error('Import failed', { cause: 'Reading file failed' }); }
    if (!fileContent.includes('date,note,income,expense')) { throw Error('Import failed', { cause: 'File data may have the wrong format' }); }
    fileContent = fileContent.split('\n');

    try {
        let imports = await getImports(accountId); 
        if (newRecordsOnly && imports.length) {
            const fileName = path.parse(imports[0].fileName).name;
            const lastIndex = fileName.lastIndexOf('-');
            const newFileName = `${fileName.substring(0, lastIndex)}:${fileName.substring(lastIndex + 1)}`;
            const lastUploadDate = new Date(newFileName).toISOString();
            fileContent = fileContent.filter(row => row == fileContent[0] || row.substring(0, 24) > lastUploadDate);
            if (fileContent.length === 1) {
                return 'Transactions up to date, file not imported';
            }
            await fs.promises.writeFile(file, fileContent.join('\n'));
        }
        const recordsLength = fileContent.length;
        const previousIds = new Set(imports.map((item) => item.itemId));
        await upload(file, importEmail, accountId);
        let newImport = null;
        for (let attempt = 0; attempt < 10 && !newImport; attempt++) {
            if (attempt) { await new Promise((resolve) => setTimeout(resolve, 2000)); }
            imports = await getImports(accountId);
            newImport = imports.find((item) => !previousIds.has(item.itemId));
        }
        if (!newImport) {
            throw Error('Import failed', { cause: 'Uploaded file not found in imports. Please check the import e-mail address and account id' });
        }
        const fileId = newImport.itemId;
        if (process) {
            const transactionId = await processImport(fileId, recordsLength);
            return transactionId;
        }
        return fileId;
    } catch (err) {
        throw Error('Import failed', { cause: err });
    }
}

export default { login, getImports, importFile }
