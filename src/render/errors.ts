export interface DomainError {
  message: string
  type: 'conflict' | 'validation' | 'not_found' | 'permission'
}
