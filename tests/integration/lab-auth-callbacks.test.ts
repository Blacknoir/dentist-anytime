import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { NextAuthConfig } from "next-auth"
import { prisma } from "@/lib/prisma"

const harness = vi.hoisted(() => ({
    config: undefined as NextAuthConfig | undefined,
    cookies: new Map<string, string>(),
}))

vi.mock("next-auth", () => ({
    default: (config: NextAuthConfig) => {
        harness.config = config
        return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn() }
    },
}))

vi.mock("next/headers", () => ({
    cookies: async () => ({
        get: (name: string) => {
            const value = harness.cookies.get(name)
            return value === undefined ? undefined : { value }
        },
        delete: (name: string) => harness.cookies.delete(name),
    }),
}))

beforeAll(async () => {
    // Load the real configuration, bypassing only the setup's request mock.
    await vi.importActual("@/auth")
})

beforeEach(() => harness.cookies.clear())

function config() {
    if (!harness.config) throw new Error("Authentication configuration was not loaded")
    return harness.config
}

describe("Lab registration through the authentication callbacks", () => {
    it.each(["DESIGNER", "DENTIST", "LAB", "PATIENT"])(
        "keeps the %s hint until account creation, then sets the matching JWT role",
        async (role) => {
            const auth = config()
            harness.cookies.set("pending_role", role)
            const email = `new-${role.toLowerCase()}@example.test`

            // Auth.js authorizes the OAuth profile BEFORE inserting the user.
            await auth.callbacks!.signIn!({ user: { id: "google-provider-id", email } })
            expect(harness.cookies.get("pending_role")).toBe(role)

            const user = await prisma.user.create({ data: { email, role: "PATIENT" } })
            await auth.events!.createUser!({ user })
            const token = await auth.callbacks!.jwt!({ token: {}, user, trigger: "signUp" })
            expect(token?.role).toBe(role)
            if (role === "DESIGNER") {
                expect(await prisma.designerProfile.count({ where: { userId: user.id } })).toBe(1)
            }
            await auth.events!.signIn!({ user, isNewUser: true })
            expect(harness.cookies.has("pending_role")).toBe(false)
        }
    )

    it.each(["DENTIST", "DESIGNER", "LAB", "PATIENT", "ADMIN"])(
        "preserves an existing %s account even when a different role was selected",
        async (role) => {
            const auth = config()
            const user = await prisma.user.create({
                data: { email: `existing-${role.toLowerCase()}@example.test`, role },
            })
            harness.cookies.set("pending_role", role === "DESIGNER" ? "DENTIST" : "DESIGNER")
            await auth.callbacks!.signIn!({ user })
            await auth.events!.signIn!({ user, isNewUser: false })
            expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).role).toBe(role)
            expect(harness.cookies.has("pending_role")).toBe(false)
        }
    )

    it("refreshes a stale patient JWT from the database after professional registration", async () => {
        const user = await prisma.user.create({
            data: { email: "updated-designer@example.test", role: "DESIGNER" },
        })
        const token = await config().callbacks!.jwt!({
            token: { id: user.id, role: "PATIENT" },
            user: undefined as never, // Updates have no OAuth user in Auth.js.
            trigger: "update",
            session: { id: "someone-else", role: "ADMIN" },
        })
        expect(token).toMatchObject({ id: user.id, role: "DESIGNER" })
    })
})
