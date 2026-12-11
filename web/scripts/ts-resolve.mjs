// Lets `node --test` load the app's TypeScript modules, which import siblings without an extension.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (e?.code !== "ERR_MODULE_NOT_FOUND" || !/^\.{1,2}\//.test(specifier)) throw e;
      return next(`${specifier}.ts`, context);
    }
  },
});
