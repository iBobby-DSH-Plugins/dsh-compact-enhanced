/** Restore the own descriptor, even when Cordis returns a proxy for the method. */
export function replaceRuntimeMethod(owner, key, replacement) {
    const original = Object.getOwnPropertyDescriptor(owner, key);
    Object.defineProperty(owner, key, {
        configurable: original?.configurable ?? true,
        enumerable: original?.enumerable ?? false,
        writable: original?.writable ?? true,
        value: replacement,
    });
    return () => {
        if (Object.getOwnPropertyDescriptor(owner, key)?.value !== replacement)
            return;
        if (original === undefined)
            Reflect.deleteProperty(owner, key);
        else
            Object.defineProperty(owner, key, original);
    };
}
//# sourceMappingURL=runtime-method.js.map