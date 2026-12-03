import { createContext, useContext } from 'react'
import type { Row } from '../api'
import { isAdministrator } from '../auth'

export const AuthContext = createContext<Row | null>(null)
export const useAuth = () => useContext(AuthContext)
export const useManageData = () => !!useAuth()?.capabilities?.manage_data
export const useIsAdministrator = () => isAdministrator(useAuth())
