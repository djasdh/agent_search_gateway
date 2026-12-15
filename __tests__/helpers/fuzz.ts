/** fuzz 属性选择与公共配置读取。 */

/** 未指定 FUZZ_PROPERTY 时全部属性运行；指定时只启用同名属性。 */
export function isFuzzPropertyEnabled(propertyId: string): boolean {
  const selected = process.env.FUZZ_PROPERTY;
  return selected === undefined || selected === "" || selected === propertyId;
}
